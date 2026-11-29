package codex

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"time"

	"golang.org/x/net/websocket"
)

// The wrapper-owned app-server's Unix listener speaks JSON-RPC over
// WebSocket frames. This passive client only reads thread state for the
// account-switch idle gate: it never starts, steers or answers anything.
type appServerConn struct {
	conn     *websocket.Conn
	sequence int
}

const appServerRPCTimeout = 5 * time.Second

func dialAppServer(ctx context.Context, socket string) (*appServerConn, error) {
	if socket == "" {
		return nil, ErrNoReceiverBackend
	}
	raw, err := (&net.Dialer{Timeout: appServerRPCTimeout}).DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(appServerRPCTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = raw.SetDeadline(deadline)
	cfg, err := websocket.NewConfig("ws://localhost/", "http://localhost/")
	if err != nil {
		raw.Close()
		return nil, err
	}
	conn, err := websocket.NewClient(cfg, raw)
	if err != nil {
		raw.Close()
		return nil, err
	}
	conn.MaxPayloadBytes = 1 << 20
	c := &appServerConn{conn: conn}
	var initialized json.RawMessage
	if err := c.call("initialize", map[string]any{"clientInfo": map[string]any{"name": "cxx-account-switch", "version": "1"}, "capabilities": map[string]any{"experimentalApi": true}}, &initialized); err != nil {
		c.close()
		return nil, err
	}
	if err := websocket.JSON.Send(conn, map[string]any{"method": "initialized"}); err != nil {
		c.close()
		return nil, err
	}
	return c, nil
}

func (c *appServerConn) close() { _ = c.conn.Close() }

func (c *appServerConn) call(method string, params, result any) error {
	c.sequence++
	if err := websocket.JSON.Send(c.conn, map[string]any{"id": c.sequence, "method": method, "params": params}); err != nil {
		return err
	}
	for {
		var response struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if err := websocket.JSON.Receive(c.conn, &response); err != nil {
			return fmt.Errorf("app-server %s: %w", method, err)
		}
		// Notifications and server requests belong to the TUI.
		if response.Method != "" || string(response.ID) != strconv.Itoa(c.sequence) {
			continue
		}
		if len(response.Error) > 0 && string(response.Error) != "null" {
			var detail struct {
				Code int `json:"code"`
			}
			_ = json.Unmarshal(response.Error, &detail)
			return fmt.Errorf("app-server %s failed (code %d)", method, detail.Code)
		}
		return json.Unmarshal(response.Result, result)
	}
}

// threadStatusIdle maps a thread status type to "no turn runs on it". A
// thread that is not loaded or stopped on a system error runs nothing; an
// active one (also waiting on an approval or user input) and every unknown
// status count as busy.
func threadStatusIdle(status string) bool {
	switch status {
	case "idle", "notLoaded", "systemError":
		return true
	}
	return false
}

// AppServerIdle reports whether no thread loaded in the app-server on socket
// runs a turn. Any error is returned; callers treat it as busy.
func AppServerIdle(ctx context.Context, socket string) (bool, error) {
	idle, _, err := AppServerThreads(ctx, socket)
	return idle, err
}

// AppServerThreads reads the app-server on socket: whether no loaded thread
// runs a turn, and how many threads are loaded. A freshly started app-server
// has none until a client (the --remote TUI reconnecting) resumes one, so a
// loaded thread after a restart is the TUI's thread reattached.
func AppServerThreads(ctx context.Context, socket string) (idle bool, loaded int, err error) {
	c, err := dialAppServer(ctx, socket)
	if err != nil {
		return false, 0, err
	}
	defer c.close()
	var list struct {
		Data       []string `json:"data"`
		NextCursor *string  `json:"nextCursor"`
	}
	if err := c.call("thread/loaded/list", map[string]any{}, &list); err != nil {
		return false, 0, err
	}
	if list.NextCursor != nil && *list.NextCursor != "" {
		return false, len(list.Data), errors.New("app-server thread list is incomplete")
	}
	for _, id := range list.Data {
		var read struct {
			Thread struct {
				Status struct {
					Type string `json:"type"`
				} `json:"status"`
			} `json:"thread"`
		}
		if err := c.call("thread/read", map[string]any{"threadId": id, "includeTurns": false}, &read); err != nil {
			return false, len(list.Data), err
		}
		if !threadStatusIdle(read.Thread.Status.Type) {
			return false, len(list.Data), nil
		}
	}
	return true, len(list.Data), nil
}
