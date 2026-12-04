package communicator

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

func Command(args []string, in io.Reader, out, stderr io.Writer, version string) int {
	if clihelp.Requested(args) {
		fmt.Fprintln(out, "Usage: cxx communicator status|doctor|mcp ENGINE|install|start|stop|uninstall|run|rollback")
		return 0
	}
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer cancel()
	if len(args) > 0 && args[0] == "migration" {
		if err := residentManagement(ctx, args[1:], out); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	}
	if len(args) == 3 && args[0] == "serve" && args[1] == "--config" {
		if err := serve(ctx, args[2], version); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	}
	if len(args) == 2 && args[0] == "mcp" {
		Configure(ctx)
		if err := mcp(ctx, args[1], in, out); err != nil {
			fmt.Fprintln(stderr, err)
			return 1
		}
		return 0
	}
	if len(args) == 0 || args[0] == "status" || args[0] == "doctor" {
		Configure(ctx)
		failed, warnings := statusReportWarnings(out, version)
		for _, warning := range warnings {
			fmt.Fprintln(stderr, "communicator: warning:", warning)
		}
		if failed && len(args) > 0 && args[0] == "doctor" {
			return 1
		}
		return 0
	}
	fmt.Fprintln(stderr, "usage: cxx communicator [status|doctor|mcp ENGINE]")
	return 2
}

// mcpShutdownGrace bounds how long a cancelled adapter waits for in-flight
// replies, matching the owner's terminate drain.
const mcpShutdownGrace = 3 * time.Second

func mcp(ctx context.Context, engine string, in io.Reader, out io.Writer) error {
	path, err := config.DefaultPathForEngine(engine)
	if err != nil {
		return err
	}
	key, err := signing.PublicKey()
	if err != nil {
		return err
	}
	cfg, err := config.LoadForEngine(path, key, false, engine)
	if err != nil {
		return err
	}
	bearer := os.Getenv("CXX_MCP_BEARER")
	if bearer == "" {
		return fmt.Errorf("managed MCP credential missing; synchronize engine config")
	}
	direct, err := directTransport(cfg)
	if err != nil {
		return err
	}
	client := &http.Client{Transport: Wrap(direct), Timeout: 120 * time.Second, CheckRedirect: httpguard.Redirect}
	var brokerClient *http.Client
	if socket := os.Getenv("CXX_AGENT_PORTAL_SOCKET"); socket != "" {
		brokerClient = &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socket)
		}}, Timeout: 120 * time.Second}
	}
	var writes sync.Mutex
	// Relay replies byte-exact on one line: decoding into any would round
	// integer IDs beyond float64 precision that sameMCPID compares exactly.
	write := func(raw []byte) {
		var line bytes.Buffer
		if json.Compact(&line, raw) == nil {
			line.WriteByte('\n')
			writes.Lock()
			out.Write(line.Bytes())
			writes.Unlock()
		}
	}
	forward := func(raw []byte) (int, http.Header, []byte, error) {
		req, _ := http.NewRequestWithContext(ctx, "POST", strings.TrimRight(cfg.Orchestrator.BaseURL, "/")+"/mcp", bytes.NewReader(raw))
		req.Header.Set("Authorization", "Bearer "+bearer)
		req.Header.Set("X-Engine", engine)
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json")
		requestClient := client
		if brokerClient != nil {
			req.URL.Scheme = "http"
			req.URL.Host = "local"
			req.URL.Path = "/_mcp"
			requestClient = brokerClient
		}
		res, err := requestClient.Do(req)
		if err != nil {
			return 0, nil, nil, err
		}
		body, err := httpguard.ReadLimit(res.Body, 16*1024*1024)
		res.Body.Close()
		if err == nil && res.StatusCode >= 400 {
			err = fmt.Errorf("CoCo MCP HTTP %d", res.StatusCode)
		}
		return res.StatusCode, res.Header, body, err
	}
	// The native client may keep stdin open after SIGTERM, so reading must not
	// hold the process: on cancellation stop accepting input, let in-flight
	// requests report their (unknown) outcome, then exit.
	lines := make(chan []byte)
	scanErr := make(chan error, 1)
	go func() {
		scanner := bufio.NewScanner(in)
		scanner.Buffer(make([]byte, 4096), 8*1024*1024)
		for scanner.Scan() {
			select {
			case lines <- append([]byte(nil), scanner.Bytes()...):
			case <-ctx.Done():
				return
			}
		}
		scanErr <- scanner.Err()
	}()
	var work sync.WaitGroup
	// Replies go out on their own goroutines, so a native client that stops
	// reading stdout can block only them, never the loop watching ctx.
	reply := func(raw []byte) {
		work.Add(1)
		go func() { defer work.Done(); write(raw) }()
	}
	// Cancelled requests fail at once, so writable unknown-outcome replies
	// land well within the grace; a stalled stdout cannot hold the process
	// past it. At EOF every reply is awaited unless a signal arrives first.
	drain := func(err error) error {
		drained := make(chan struct{})
		go func() { work.Wait(); close(drained) }()
		select {
		case <-drained:
			return err
		case <-ctx.Done():
		}
		select {
		case <-drained:
		case <-time.After(mcpShutdownGrace):
		}
		return err
	}
	for {
		var raw []byte
		select {
		case <-ctx.Done():
			return drain(nil)
		case err := <-scanErr:
			return drain(err)
		case raw = <-lines:
		}
		raw = bytes.TrimSpace(raw)
		if len(raw) == 0 {
			continue
		}
		if !json.Valid(raw) {
			reply([]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}`))
			continue
		}
		requests, batch, ok := mcpRequests(raw)
		if !ok {
			reply([]byte(`{"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"Invalid Request"}}`))
			continue
		}
		work.Add(1)
		go func() {
			defer work.Done()
			status, header, body, err := forward(raw)
			if len(requests) == 0 {
				// Nothing awaits a reply, but the API still answers invalid
				// members and malformed objects with id null. Pass only
				// those through; never synthesize one for a notification.
				if err != nil || len(bytes.TrimSpace(body)) == 0 {
					return
				}
				if batch {
					if kept := mcpBatchReplies(nil, status, body); len(kept) > 0 {
						raw, _ := json.Marshal(kept)
						write(raw)
					}
				} else if mcpResponseValid(json.RawMessage("null"), body) {
					write(body)
				}
				return
			}
			if !batch {
				if err != nil {
					body = mcpFailure(requests[0], status, header, body)
				} else if !mcpResponseValid(requests[0].id, body) {
					body = mcpFailure(requests[0], status, nil, nil)
				}
				write(body)
				return
			}
			if err != nil {
				failures := make([]json.RawMessage, 0, len(requests))
				for _, request := range requests {
					failures = append(failures, mcpFailure(request, status, header, body))
				}
				body, _ = json.Marshal(failures)
			} else {
				body, _ = json.Marshal(mcpBatchReplies(requests, status, body))
			}
			write(body)
		}()
	}
}

type mcpRequest struct {
	id, raw json.RawMessage
}

// mcpRequests returns the objects that expect a reply. A batch (JSON-RPC 2.0,
// MCP 2025-03-26) is forwarded whole. Like the API dispatcher, a missing or
// null id is a notification: it gets no reply, and an all-notification batch
// is answered with 202. ok is false for input that is neither an object nor a non-empty array.
func mcpRequests(raw []byte) (requests []mcpRequest, batch, ok bool) {
	add := func(item json.RawMessage) bool {
		var request map[string]json.RawMessage
		if json.Unmarshal(item, &request) != nil || request == nil {
			return false
		}
		if id := request["id"]; len(id) > 0 && string(id) != "null" {
			requests = append(requests, mcpRequest{id: id, raw: item})
		}
		return true
	}
	if raw[0] != '[' {
		ok := add(raw)
		return requests, false, ok
	}
	var items []json.RawMessage
	if json.Unmarshal(raw, &items) != nil || len(items) == 0 {
		return nil, true, false
	}
	for _, item := range items {
		// Invalid members still go upstream; the server answers each with id null.
		add(item)
	}
	return requests, true, true
}

// mcpBatchReplies keeps each valid reply that answers a request once, and the
// server's id null Invalid Request answers. Any request left unanswered by a
// lost, malformed or partial reply gets its own unknown-outcome error; nothing
// is ever resent.
func mcpBatchReplies(requests []mcpRequest, status int, body []byte) []json.RawMessage {
	var replies []json.RawMessage
	_ = json.Unmarshal(body, &replies)
	answered := make([]bool, len(requests))
	kept := make([]json.RawMessage, 0, len(requests))
	for _, reply := range replies {
		var envelope struct {
			ID json.RawMessage `json:"id"`
		}
		if json.Unmarshal(reply, &envelope) != nil {
			continue
		}
		if string(envelope.ID) == "null" {
			if mcpResponseValid(envelope.ID, reply) {
				kept = append(kept, reply)
			}
			continue
		}
		for i, request := range requests {
			if !answered[i] && mcpResponseValid(request.id, reply) {
				answered[i] = true
				kept = append(kept, reply)
				break
			}
		}
	}
	for i, request := range requests {
		if !answered[i] {
			kept = append(kept, mcpFailure(request, status, nil, nil))
		}
	}
	return kept
}

// Preserve an ambiguous write's meaning at the model-facing boundary. A generic
// tool failure invites a fresh retry even when the server already committed it.
// Forward only a bounded machine code, never an upstream body or credentials.
func mcpFailure(request mcpRequest, status int, header http.Header, body []byte) []byte {
	code := upstreamErrorCode(body)
	if status < 400 {
		code = "communicator_outcome_unknown"
	} else if code == "" {
		code = "communicator_request_failed"
	}
	// Name the validated status and code: native clients show only the
	// message, so a fixed sentence hid whether a retry could help.
	message := fmt.Sprintf("CoCo request rejected (HTTP %d, %s).", status, code)
	// The dispatcher applies this limit after the route has returned. Its
	// effects may already be committed even though no usable reply fits.
	unknown := code == "communicator_outcome_unknown" || code == "communicator_response_too_large"
	// The owner answers 503 communicator_unavailable only for a request that
	// provably never reached the control channel (the connection was down or
	// ended before the frame was written), so any tool may be called again.
	notSent := status == http.StatusServiceUnavailable && code == "communicator_unavailable"
	// The server's in-flight cap refuses a frame before authorization and
	// dispatch, so this request, read or write, never ran.
	busy := status == http.StatusTooManyRequests && code == "communicator_busy"
	gatewayFailure := status == http.StatusBadGateway || status == http.StatusServiceUnavailable || status == http.StatusGatewayTimeout
	// Use the existing MCP content-read allowlist. In a mixed batch the
	// retry hint applies only to this read, never to the entire batch.
	// The native broker renews an expired bridge credential for the next
	// call. /mcp checks it before dispatch, but a mutation's response proof
	// can fail after commit, so only an allowlisted read may be repeated.
	bridgeExpired := status == http.StatusUnauthorized && code == "agent_bridge_expired"
	retryRead := !unknown && (gatewayFailure || bridgeExpired) && cacheCandidate(frame{Method: http.MethodPost, Path: "/mcp", Body: request.raw})
	if unknown {
		message = "Request outcome unknown; it may already have completed. Verify its result before retrying and retain the original idempotency or claim identifiers."
	} else if notSent {
		message = "CoCo communicator is reconnecting to the orchestrator; the request was not sent and may be retried shortly."
	} else if busy {
		message = "CoCo communicator is busy (HTTP 429, communicator_busy); the request was not sent and may be retried shortly."
	} else if retryRead && bridgeExpired {
		message = "CoCo native session credential expired and is being renewed (HTTP 401, agent_bridge_expired); retry this read individually."
	} else if retryRead {
		message = fmt.Sprintf("CoCo gateway unavailable (HTTP %d, %s); retry this read individually shortly.", status, code)
	}
	data := map[string]any{"code": code, "http_status": status, "outcome_unknown": unknown, "retryable": notSent || busy || retryRead}
	if busy {
		data["retry_after_seconds"] = busyRetryAfter(header)
	}
	if notSent {
		// Say why and since when, so a caller can tell a deploy's 502 from a
		// lasting outage (feedback 34e0c74b). Only validated typed values and
		// fixed wording: the owner's error text is never forwarded.
		outage := outageFromUnavailable(body)
		if detail := outage.sentence(); detail != "" {
			message += " " + detail
		}
		outage.data(data)
	}
	raw, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": request.id, "error": map[string]any{
		"code": -32000, "message": message, "data": data,
	}})
	return raw
}

// busyRetryAfter reads the delta-seconds Retry-After of a busy refusal,
// bounded to 1..60 seconds. A missing, malformed or HTTP-date value means 1.
func busyRetryAfter(header http.Header) int {
	seconds, err := strconv.Atoi(strings.TrimSpace(header.Get("Retry-After")))
	if err != nil || seconds < 1 {
		return 1
	}
	return min(seconds, 60)
}

func mcpResponseValid(id json.RawMessage, body []byte) bool {
	var response struct {
		JSONRPC string          `json:"jsonrpc"`
		ID      json.RawMessage `json:"id"`
		Result  json.RawMessage `json:"result"`
		Error   json.RawMessage `json:"error"`
	}
	if json.Unmarshal(body, &response) != nil || response.JSONRPC != "2.0" ||
		!sameMCPID(response.ID, id) || ((len(response.Result) > 0) == (len(response.Error) > 0)) {
		return false
	}
	if len(response.Result) > 0 {
		return true
	}
	// An error must be an object with both required typed fields. In particular
	// null, missing fields and fractional codes are not a completed RPC reply.
	var rpcError struct {
		Code    *int64  `json:"code"`
		Message *string `json:"message"`
	}
	return json.Unmarshal(response.Error, &rpcError) == nil && rpcError.Code != nil && rpcError.Message != nil
}

func sameMCPID(a, b json.RawMessage) bool {
	decode := func(raw json.RawMessage) (any, error) {
		decoder := json.NewDecoder(bytes.NewReader(raw))
		decoder.UseNumber()
		var value any
		err := decoder.Decode(&value)
		return value, err
	}
	left, err := decode(a)
	if err != nil {
		return false
	}
	right, err := decode(b)
	if err != nil {
		return false
	}
	switch value := left.(type) {
	case string:
		other, ok := right.(string)
		return ok && value == other
	case json.Number:
		other, ok := right.(json.Number)
		if !ok {
			return false
		}
		x, validX := canonicalRPCNumber(value.String())
		y, validY := canonicalRPCNumber(other.String())
		return validX && validY && x == y
	case nil:
		return right == nil
	}
	return false
}

// Compare decimal values exactly: float64 would collapse distinct large IDs.
// Normalization is linear in the bounded JSON input and never expands an exponent.
func canonicalRPCNumber(raw string) (string, bool) {
	mantissa, exponent := raw, "0"
	if i := strings.IndexAny(raw, "eE"); i >= 0 {
		mantissa, exponent = raw[:i], raw[i+1:]
	}
	negative := strings.HasPrefix(mantissa, "-")
	mantissa = strings.TrimPrefix(mantissa, "-")
	var offset int64
	if i := strings.IndexByte(mantissa, '.'); i >= 0 {
		offset = -int64(len(mantissa) - i - 1)
		mantissa = mantissa[:i] + mantissa[i+1:]
	}
	mantissa = strings.TrimLeft(mantissa, "0")
	if mantissa == "" {
		return "0", true
	}
	digits := strings.TrimRight(mantissa, "0")
	offset += int64(len(mantissa) - len(digits))
	exp, err := strconv.ParseInt(exponent, 10, 64)
	const maxInt64 = int64((1 << 63) - 1)
	const minInt64 = -maxInt64 - 1
	if err != nil || offset > 0 && exp > maxInt64-offset || offset < 0 && exp < minInt64-offset {
		return "", false
	}
	if negative {
		digits = "-" + digits
	}
	return digits + "e" + strconv.FormatInt(exp+offset, 10), true
}

// statusReport writes one JSON line per configured endpoint, and always at
// least one line: a status that prints nothing reads as success to an
// operator. It reports whether any endpoint is unhealthy. An owner older than
// this cxx (version) gets a stale_owner warning with its remedy; it still runs,
// so the warning alone does not fail doctor.
func statusReport(out io.Writer, version string) bool {
	failed, _ := statusReportWarnings(out, version)
	return failed
}

// statusReportWarnings also returns, for stderr, one sentence per owner that
// has been stale for long (see staleOwner).
func statusReportWarnings(out io.Writer, version string) (failed bool, warnings []string) {
	enc := json.NewEncoder(out)
	count := 0
	// Every "not running" line names the runtime directory that was searched:
	// under sudo without XDG_RUNTIME_DIR the owner usually listens elsewhere.
	unreachable := func(record map[string]any) {
		failed = true
		root, source := runtimeRootSource()
		record["running"] = false
		record["runtime_dir"] = root
		record["runtime_dir_source"] = source
		if source == "tmp" {
			record["hint"] = fmt.Sprintf("XDG_RUNTIME_DIR is unset and /run/user/%d is missing or unusable; searched %s. If the owner runs under systemd --user, retry with XDG_RUNTIME_DIR=/run/user/%d", os.Getuid(), root, os.Getuid())
		}
		enc.Encode(record)
	}
	registry.Range(func(_, v any) bool {
		count++
		ep := v.(*endpoint)
		if ep.setupErr != nil {
			// The local socket was refused (an unsafe or unusable runtime directory):
			// say why instead of an empty socket and no explanation.
			unreachable(map[string]any{"server": ep.base, "socket": ep.localSocket(), "error": oneLine(ep.setupErr.Error(), 240)})
			return true
		}
		res, err := unixClient(ep.localSocket(), 2*time.Second).Get("http://communicator.local/_comm/status")
		if err != nil {
			unreachable(map[string]any{"server": ep.base, "socket": ep.localSocket(), "error": oneLine(err.Error(), 240)})
			return true
		}
		defer res.Body.Close()
		var status map[string]any
		if res.StatusCode != http.StatusOK {
			body, _ := io.ReadAll(io.LimitReader(res.Body, 512))
			unreachable(map[string]any{"server": ep.base, "socket": ep.localSocket(), "error": oneLine(fmt.Sprintf("status endpoint answered HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(body))), 240)})
			return true
		}
		if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&status); err != nil || status == nil {
			msg := "status endpoint returned no JSON object"
			if err != nil {
				msg = "status endpoint returned invalid JSON: " + err.Error()
			}
			unreachable(map[string]any{"server": ep.base, "socket": ep.localSocket(), "error": oneLine(msg, 240)})
			return true
		}
		if stale, warning := staleOwner(status, version, statusNow()); stale != nil {
			status["stale_owner"] = stale
			if warning != "" {
				warnings = append(warnings, warning)
			}
		}
		enc.Encode(status)
		if status["resident_error"] != "" && status["resident_error"] != nil {
			failed = true
		}
		if status["connected"] != true && status["https_fallback"] != true {
			failed = true
		}
		// A connected transport does not prove MCP calls are accepted: each
		// frame carries the native client's own bearer (feedback e099e458).
		if mcp, ok := status["mcp"].(map[string]any); ok && mcp["state"] == "unauthorized" {
			failed = true
		}
		if update, ok := status["update"].(map[string]any); ok && update["state"] == "failed" {
			failed = true
		}
		// Below the server's minimum API level with the immediate update stuck
		// in backoff needs an operator; update_required (in progress) and
		// update_queued (waiting for no agents online) only inform.
		if api, ok := status["api"].(map[string]any); ok && api["state"] == APIStateBackoff {
			failed = true
		}
		if scopes, ok := status["sync_scopes"].([]any); ok {
			for _, raw := range scopes {
				scope, _ := raw.(map[string]any)
				auth, _ := scope["auth"].(map[string]any)
				if scope["content_error"] != "" || auth["state"] == "error" {
					failed = true
				}
			}
		}
		return true
	})
	if count == 0 {
		enc.Encode(map[string]any{"enabled": false, "reason": "No signed communicator capability"})
	}
	return failed, warnings
}
