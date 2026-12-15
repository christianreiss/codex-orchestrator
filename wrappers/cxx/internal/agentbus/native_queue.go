package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/websocket"
)

// The app-server Unix listener uses WebSocket frames, not JSONL. Connect
// directly to the protected socket; no additional native model process exists.
type nativeQueue struct {
	mu       sync.Mutex
	conn     *websocket.Conn
	deadline time.Time
	sequence int
	// observedWatchdogTurn is the newest failed turn classified here: its
	// local consequences (abandoning held work, the auto-continue) happen
	// once. lastWatchdogTurn is the newest one whose failure report the
	// broker acknowledged; it advances only on that 2xx
	// (acknowledgeWatchdogTurn), never on observation.
	observedWatchdogTurn string
	lastWatchdogTurn     string
	// lastCompletedTurn is the newest completed turn seen; a change means the
	// session made progress, which resets the auto-continue attempt budget.
	lastCompletedTurn string
	thread            string
	// openedAt is when this connection was made; lastQuotaLimit says whether
	// the newest failure observed is the account's usage limit, refused after
	// openedAt (see codexUsageLimitTurn).
	openedAt       time.Time
	lastQuotaLimit bool
}

func openNativeQueue(ctx context.Context, socket string) (*nativeQueue, error) {
	return openNativeQueueUntil(ctx, socket, time.Time{})
}

func openNativeQueueUntil(ctx context.Context, socket string, deadline time.Time) (*nativeQueue, error) {
	if !deadline.IsZero() {
		var cancel context.CancelFunc
		ctx, cancel = context.WithDeadline(ctx, deadline)
		defer cancel()
	}
	raw, err := (&net.Dialer{Timeout: 8 * time.Second}).DialContext(ctx, "unix", socket)
	if err != nil {
		return nil, err
	}
	q := &nativeQueue{deadline: deadline, openedAt: time.Now()}
	_ = raw.SetDeadline(q.rpcDeadline())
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
	conn.MaxPayloadBytes = 8 << 20
	q.conn = conn
	var initialized map[string]any
	if err = q.call("initialize", map[string]any{"clientInfo": map[string]any{"name": "cxx-receiver", "version": "1"}, "capabilities": map[string]any{"experimentalApi": true}}, &initialized); err != nil {
		q.close()
		return nil, err
	}
	if err = websocket.JSON.Send(conn, map[string]any{"method": "initialized"}); err != nil {
		q.close()
		return nil, err
	}
	return q, nil
}
func (q *nativeQueue) close() { _ = q.conn.Close() }

func (q *nativeQueue) rpcDeadline() time.Time {
	limit := time.Now().Add(8 * time.Second)
	if !q.deadline.IsZero() && q.deadline.Before(limit) {
		return q.deadline
	}
	return limit
}

func (q *nativeQueue) setSessionName(id, name string) error {
	if q.thread == "" || q.thread != id {
		return errors.New("native naming requires the bound thread")
	}
	var out map[string]any
	return q.call("thread/name/set", map[string]any{"threadId": id, "name": name}, &out)
}
func (q *nativeQueue) call(method string, params any, result any) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	_ = q.conn.SetDeadline(q.rpcDeadline())
	q.sequence++
	if err := websocket.JSON.Send(q.conn, map[string]any{"id": q.sequence, "method": method, "params": params}); err != nil {
		return err
	}
	for {
		var response struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Result json.RawMessage `json:"result"`
			Error  json.RawMessage `json:"error"`
		}
		if err := websocket.JSON.Receive(q.conn, &response); err != nil {
			return fmt.Errorf("native %s: %w", method, err)
		}
		// Server requests and notifications belong to the terminal client. This
		// adapter never grants native tool approvals or handles them on its behalf.
		if response.Method != "" || string(response.ID) != strconv.Itoa(q.sequence) {
			continue
		}
		if len(response.Error) > 0 && string(response.Error) != "null" {
			var detail struct {
				Code    int    `json:"code"`
				Message string `json:"message"`
			}
			_ = json.Unmarshal(response.Error, &detail)
			return &nativeRPCError{method: method, code: detail.Code, message: detail.Message}
		}
		return json.Unmarshal(response.Result, result)
	}
}

func (q *nativeQueue) identity() (string, error) {
	var list struct {
		Data       []string `json:"data"`
		NextCursor string   `json:"nextCursor"`
	}
	if err := q.call("thread/loaded/list", map[string]any{}, &list); err != nil {
		return "", err
	}
	if list.NextCursor != "" {
		return "", errors.New("native thread identity list is incomplete")
	}
	var roots []string
	var sources []any
	for _, id := range list.Data {
		var result struct {
			Thread struct {
				ID     string `json:"id"`
				Source any    `json:"source"`
			} `json:"thread"`
		}
		if err := q.call("thread/read", map[string]any{"threadId": id, "includeTurns": false}, &result); err != nil {
			return "", err
		}
		sources = append(sources, result.Thread.Source)
		if source, ok := result.Thread.Source.(string); ok && (source == "cli" || source == "vscode" || source == "unknown") {
			roots = append(roots, id)
		}
	}
	if q.thread != "" {
		for _, id := range roots {
			if id == q.thread {
				return q.thread, nil
			}
		}
	}
	// /new and /resume can replace the root on this launch-private socket.
	// Keep a loaded binding; replace an unloaded one only with a unique root.
	// The receiver fences old work and re-registers before using the new ID.
	if len(roots) != 1 {
		return "", fmt.Errorf("native thread identity is not unique yet (%d loaded, sources %v)", len(list.Data), sources)
	}
	q.thread = roots[0]
	return q.thread, nil
}

func (q *nativeQueue) send(id, content string) error {
	if q.thread == "" {
		return errors.New("native thread identity missing")
	}
	// A historical failure must not terminate a newly admitted delivery.
	// Observe it before queueing; only a fresh terminal turn can abandon work.
	if _, _, err := q.watchdogFailure(); err != nil {
		return err
	}
	var added struct {
		Submission struct {
			ID       string `json:"id"`
			ClientID string `json:"clientUserMessageId"`
		} `json:"queuedSubmission"`
	}
	if err := q.call("thread/queue/add", map[string]any{"threadId": q.thread, "clientUserMessageId": id, "input": []any{map[string]any{"type": "text", "text": content}}}, &added); err != nil {
		return err
	}
	if added.Submission.ID == "" || added.Submission.ClientID != id {
		return errors.New("native queue admission receipt missing or uncorrelated")
	}
	// The attached native TUI consumes its queue and starts turns at its own
	// safe boundary. Calling queue/start here races that consumer and would make
	// the adapter a second scheduler. Submission is not execution proof.
	return nil
}

// status is the thread's native status type ("idle", "active", ...), so the
// receiver can say why it is not claiming.
func (q *nativeQueue) status() (string, error) {
	var read struct {
		Thread struct {
			Status struct {
				Type string `json:"type"`
			} `json:"status"`
		} `json:"thread"`
	}
	err := q.call("thread/read", map[string]any{"threadId": q.thread, "includeTurns": false}, &read)
	return read.Thread.Status.Type, err
}

// nativeRPCError keeps the app-server error code and message so callers can
// tell "nothing to read yet" from a real failure. Error() omits the message,
// which can echo request content into receiver logs.
type nativeRPCError struct {
	method  string
	code    int
	message string
}

func (e *nativeRPCError) Error() string {
	return fmt.Sprintf("native %s failed (code %d)", e.method, e.code)
}

type nativeTurn struct {
	ID     string          `json:"id"`
	Status string          `json:"status"`
	Error  json.RawMessage `json:"error"`
	// CompletedAt is Unix seconds (app-server v2 Turn.completedAt).
	CompletedAt *int64 `json:"completedAt"`
}

// latestTurn reads only the newest turn's status and error.
//
// This used thread/read with includeTurns, which hydrates every turn and item
// of the rollout. A long session crosses the 8 MiB frame limit (a 118-turn,
// 23 MB rollout answers with 8.6 MB) and the read fails. It runs before every
// queue admission, so such a session could no longer receive anything: each
// claimed message ended native_submission_uncertain without reaching the
// model, and the receiver reconnected. thread/turns/list with limit 1 and no
// items stays a few hundred bytes. Codex answers -32601 for a thread with no
// persisted turn yet (a fresh launch before its first prompt). That is an empty
// history, not a failure, or a new idle session could never get its first
// message. Codex 0.163.0 also returns -32600 with a specific materialization
// diagnostic before the first user message, including on receiver startup.
func (q *nativeQueue) latestTurn() (*nativeTurn, error) {
	turn, err := q.latestTurnPage()
	var rpc *nativeRPCError
	if errors.As(err, &rpc) && rpc.code == -32600 &&
		rpc.message == "thread "+q.thread+" is not materialized yet; thread/turns/list is unavailable before first user message" {
		return nil, nil
	}
	unknownMethod := errors.As(err, &rpc) && ((rpc.code == -32600 && strings.Contains(rpc.message, "unknown variant")) ||
		(rpc.code == -32601 && !strings.Contains(rpc.message, "not supported yet")))
	if unknownMethod {
		// A Codex build without thread/turns/list keeps the full read.
		var read struct {
			Thread struct {
				Turns []nativeTurn `json:"turns"`
			} `json:"thread"`
		}
		err = q.call("thread/read", map[string]any{"threadId": q.thread, "includeTurns": true}, &read)
		if n := len(read.Thread.Turns); err == nil && n > 0 {
			turn = &read.Thread.Turns[n-1]
		}
	}
	if errors.As(err, &rpc) && rpc.code == -32601 {
		return nil, nil
	}
	return turn, err
}

func (q *nativeQueue) latestTurnPage() (*nativeTurn, error) {
	var page struct {
		Data []nativeTurn `json:"data"`
	}
	err := q.call("thread/turns/list", map[string]any{"threadId": q.thread, "limit": 1, "sortDirection": "desc", "itemsView": "notLoaded"}, &page)
	if err != nil || len(page.Data) == 0 {
		return nil, err
	}
	return &page.Data[0], nil
}

func (q *nativeQueue) watchdogFailure() (string, string, error) {
	failure, retry, _, err := q.watchdogFailureDetail()
	return failure, retry, err
}

// transientCapacityError is a provider-side "try again shortly" failure. Rate,
// usage and quota limits stay out: re-poking those only burns attempts until
// the account resets, and the watchdog/quota path owns them.
func transientCapacityError(lowered string) bool {
	if strings.Contains(lowered, "rate_limit") || strings.Contains(lowered, "usage limit") || strings.Contains(lowered, "quota limit") {
		return false
	}
	return strings.Contains(lowered, "at capacity") || strings.Contains(lowered, "overloaded")
}

// watchdogFailureDetail is watchdogFailure plus whether a capacity failure is
// transient and the id of the failed turn, which the auto-continue keys on.
func (q *nativeQueue) watchdogFailureDetail() (string, string, bool, error) {
	failure, retry, transient, _, err := q.observeLatestFailure()
	return failure, retry, transient, err
}

func (q *nativeQueue) observeLatestFailure() (failure, retry string, transient bool, turnID string, err error) {
	turn, err := q.latestTurn()
	if err != nil || turn == nil {
		return "", "", false, "", err
	}
	q.mu.Lock()
	defer q.mu.Unlock()
	if turn.Status == "completed" {
		q.lastCompletedTurn = turn.ID
	}
	if turn.ID == q.observedWatchdogTurn || turn.ID == q.lastWatchdogTurn || (turn.Status != "failed" && turn.Status != "interrupted") {
		return "", "", false, "", nil
	}
	q.observedWatchdogTurn = turn.ID
	q.lastQuotaLimit = false
	if turn.Status == "interrupted" {
		return "user_stop", "", false, turn.ID, nil
	}
	if codexUsageLimitError(turn.Error) {
		// The provider refused the turn with the account's usage limit. Only
		// a refusal this connection saw happen is reported as one: a receiver
		// that starts again (the backend restarted for an account switch)
		// finds the old account's failure as the newest turn, and the scope
		// is bound to the next account by then.
		q.lastQuotaLimit = turn.CompletedAt != nil && !time.Unix(*turn.CompletedAt, 0).Before(q.openedAt.Truncate(time.Second))
		return "capacity", scheduleRetryAt(string(turn.Error), time.Now()), false, turn.ID, nil
	}
	switch codexErrorVariant(turn.Error) {
	case "unauthorized":
		// The provider rejected the login (401). Like a usage limit, only a
		// rejection this connection saw happen names the bound account: a
		// receiver started again after a switch finds the old account's
		// failed turn first, and keeps the earlier classification for it.
		if turn.CompletedAt != nil && !time.Unix(*turn.CompletedAt, 0).Before(q.openedAt.Truncate(time.Second)) {
			return "auth", "", false, turn.ID, nil
		}
		return "blocked", "", false, turn.ID, nil
	case "rateLimitExceeded":
		// A rate limit waits like a usage limit; re-poking only burns attempts.
		return "capacity", scheduleRetryAt(string(turn.Error), time.Now()), false, turn.ID, nil
	case "serverOverloaded", "flexUnavailable", "policyCapacityUnavailable":
		return "capacity", scheduleRetryAt(string(turn.Error), time.Now()), true, turn.ID, nil
	case "apiKeySpendLimitExceeded", "projectSpendLimitExceeded", "organizationSpendLimitExceeded", "sessionBudgetExceeded":
		// A spend cap, an exhausted credit balance or a budget waits for a
		// person, not for a reset (0.172 texts: "You hit your spend cap…",
		// "Your workspace is out of credits…", "… has reached its spend limit.").
		return "blocked", "", false, turn.ID, nil
	}
	// Text matching only for errors without a known structured variant
	// (older Codex releases, transport errors).
	text := strings.ToLower(string(turn.Error))
	if strings.Contains(text, "spend cap") || strings.Contains(text, "spend limit") || strings.Contains(text, "out of credits") {
		return "blocked", "", false, turn.ID, nil
	}
	if strings.Contains(text, "at capacity") || strings.Contains(text, "rate_limit") || strings.Contains(text, "overloaded") || strings.Contains(text, "usage limit") || strings.Contains(text, "quota limit") {
		return "capacity", scheduleRetryAt(string(turn.Error), time.Now()), transientCapacityError(text), turn.ID, nil
	}
	if strings.Contains(text, "authentication") || strings.Contains(text, "billing") || strings.Contains(text, "invalid_api_key") {
		return "blocked", "", false, turn.ID, nil
	}
	return "crash", "", false, turn.ID, nil
}

// codexUsageLimitError reports a turn error whose structured
// codexErrorInfo is usageLimitExceeded (Codex maps the ChatGPT plan's
// usage_limit_reached, usage_not_included and insufficient_quota to it). It
// is a unit variant serialized as a string; an object form is tolerated.
// Rate limits, overload and capacity are other variants and say nothing
// about the account.
func codexUsageLimitError(raw json.RawMessage) bool {
	return codexErrorVariant(raw) == "usageLimitExceeded"
}

// codexErrorVariant is the name of a turn error's structured codexErrorInfo
// (codex 0.172 app-server schema: a unit variant serialized as a string, or an
// object with one key such as httpConnectionFailed), "" without one.
func codexErrorVariant(raw json.RawMessage) string {
	var turnErr struct {
		Info json.RawMessage `json:"codexErrorInfo"`
	}
	if len(raw) == 0 || json.Unmarshal(raw, &turnErr) != nil || len(turnErr.Info) == 0 {
		return ""
	}
	var name string
	if json.Unmarshal(turnErr.Info, &name) == nil {
		return name
	}
	var variant map[string]json.RawMessage
	if json.Unmarshal(turnErr.Info, &variant) == nil && len(variant) == 1 {
		for key := range variant {
			return key
		}
	}
	return ""
}

// acknowledgeWatchdogTurn records that the failure report of turnID reached
// its owner (2xx); a report that did not stays with the receiver.
func (q *nativeQueue) acknowledgeWatchdogTurn(turnID string) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.lastWatchdogTurn = turnID
}

// quotaLimitFailure reports whether the newest failure observed was the
// account's usage limit (quota-continue moves the scope to another account).
func (q *nativeQueue) quotaLimitFailure() bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.lastQuotaLimit
}

// errNoActiveTurn: sendImmediate found no running turn and wrote nothing.
var errNoActiveTurn = errors.New("immediate delivery requires a confirmed active native turn")

// sendImmediate uses the native steering precondition documented by the installed
// app-server schema. It never starts/cancels a turn and is never retried: a lost
// reply is uncertain admission, not permission to replay.
func (q *nativeQueue) sendImmediate(id, content string) (string, error) {
	if q.thread == "" {
		return "", errors.New("native thread identity missing")
	}
	turn, err := q.latestTurn()
	if err != nil {
		return "", err
	}
	if turn == nil || turn.ID == "" || turn.Status != "inProgress" {
		return "", errNoActiveTurn
	}
	var out struct {
		TurnID string `json:"turnId"`
	}
	err = q.call("turn/steer", map[string]any{"threadId": q.thread, "expectedTurnId": turn.ID, "clientUserMessageId": id, "input": []any{map[string]any{"type": "text", "text": content}}}, &out)
	if err != nil {
		return "", err
	}
	if out.TurnID != turn.ID {
		return "", errors.New("native steering admission receipt missing or uncorrelated")
	}
	return turn.ID, nil
}
