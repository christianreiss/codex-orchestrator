package agentportal

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativewriter"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/contentnotice"
)

const brokerBodyLimit = 256 * 1024

// mcpServerName must match the server the orchestrator bakes into the engine
// client config (`client-config.ts`). A rename on either side silently drops
// the agent_* toolset, so keep the two together.
const mcpServerName = "cxx-agent"

// Broker keeps every network credential in the supervising wrapper process.
// The model process receives only a private Unix-socket path whose handler is
// bound to this one agent session and a narrow set of portal operations.
type Broker struct {
	session              *Session
	ctx                  context.Context
	cancel               context.CancelFunc
	dir                  string
	socketPath           string
	listener             net.Listener
	server               *http.Server
	closeOnce            sync.Once
	closeMu              sync.Mutex
	closeErr             error
	requestMu            sync.Mutex
	requestSeq           uint64
	requests             map[uint64]context.CancelFunc
	registryPath         string
	nativeMu             sync.Mutex
	nativeLock           *ipc.Lock
	lockedNativeID       string
	nativeID             string
	pendingNativeID      string
	approvals            claudeApprovals
	hookActivity         ActivityObservation
	hookActivityAt       time.Time
	hookInterrupt        turnInterrupt
	hookActivityNativeID string
	turnProof            ClaudeTurnProof
	turnProofNativeID    string
	// sessionIdle: 1 after a startup/resume/clear SessionStart, 2 once an
	// observer has polled the resulting unknown proof; see activityHook.
	sessionIdle int
	// rootTurnIdle is the last root hook's turn state (claudeRootTurnIdle),
	// read by the live account switch. Guarded by nativeMu.
	rootTurnIdle bool
	// turnObserver hears every change of that evidence. Guarded by nativeMu
	// and called with it held, so it must stay short and local.
	turnObserver func(idle, known bool)
	// kimiTurn is the Kimi root turn as the hooks report it (kimi_turn.go),
	// read by the Kimi account-switch restart. Guarded by nativeMu.
	kimiTurn kimiTurnState
	// nativeReportedID/At: the last native session a SessionStart hook
	// reported, and when (the Kimi restart's proof that its successor runs
	// that session). Guarded by nativeMu.
	nativeReportedID string
	nativeReportedAt time.Time
	accountMu        sync.Mutex
	accountHandler   AccountHandler
	// Failure reports of native turns (observations.go): pending until the
	// server acknowledges one, settled ids answered again without a resend.
	obsMu        sync.Mutex
	obsPending   map[string]watchdogObservation
	obsSettled   map[string]settledObservation
	obsInflight  map[string]bool
	obsWake      chan struct{}
	obsRetryBase time.Duration
}

// ReceiverOwnerSocketName is the longest Unix socket name in a launch's broker directory.
const ReceiverOwnerSocketName = "receiver-owner.sock"

func newBrokerDir() (string, error) {
	const prefix = brokerDirPrefix
	sweepOwnBrokerDirs() // killed sessions cannot remove their own
	dir, err := os.MkdirTemp("", prefix)
	if err != nil {
		return "", err
	}
	if len(filepath.Join(dir, ReceiverOwnerSocketName)) <= ipc.UnixSocketPathLimit() {
		return dir, nil
	}
	if err := os.Remove(dir); err != nil {
		return "", err
	}
	return os.MkdirTemp("/tmp", prefix)
}

func (s *Session) StartBroker(parent context.Context) (*Broker, error) {
	if s == nil || s.ID == "" || s.BridgeToken == "" {
		return nil, errors.New("agent portal: no active session for local broker")
	}
	dir, err := newBrokerDir()
	if err != nil {
		return nil, fmt.Errorf("agent portal: create broker directory: %w", err)
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("agent portal: protect broker directory: %w", err)
	}
	socketPath := filepath.Join(dir, "portal.sock")
	listener, err := net.Listen("unix", socketPath)
	if err != nil {
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("agent portal: listen on broker socket: %w", err)
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.RemoveAll(dir)
		return nil, fmt.Errorf("agent portal: protect broker socket: %w", err)
	}
	brokerCtx, brokerCancel := context.WithCancel(parent)
	broker := &Broker{
		session: s, ctx: brokerCtx, cancel: brokerCancel,
		dir: dir, socketPath: socketPath, listener: listener,
		requests:   make(map[uint64]context.CancelFunc),
		obsPending: map[string]watchdogObservation{}, obsSettled: map[string]settledObservation{},
		obsInflight: map[string]bool{}, obsWake: make(chan struct{}, 1), obsRetryBase: observationRetryBase,
	}
	if broker.loadObservations() {
		broker.wakeObservations()
	}
	go broker.runObservationReplay()
	broker.server = &http.Server{
		Handler:           broker,
		ReadHeaderTimeout: 3 * time.Second,
		IdleTimeout:       35 * time.Second,
	}
	if s.receiverAllowed {
		_, _ = LocalReceivers() // clears the entries of killed sessions
		broker.registryPath, _ = LocalReceiver{SessionID: s.ID, Socket: socketPath, Engine: s.Engine}.register()
	}
	go func() {
		if serveErr := broker.server.Serve(listener); serveErr != nil &&
			!errors.Is(serveErr, http.ErrServerClosed) && !errors.Is(serveErr, net.ErrClosed) {
			broker.recordCloseError(fmt.Errorf("agent portal broker serve: %w", serveErr))
			// Stop advertising a writable relay as soon as its local capability
			// disappears. This request uses the supervisor's direct bridge client.
			closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
			_ = broker.session.Heartbeat(closeCtx, "", "close")
			closeCancel()
			broker.cancel()
		}
	}()
	go func() {
		<-brokerCtx.Done()
		_ = broker.Close()
	}()
	return broker, nil
}

func (b *Broker) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.URL.Path == "/_mcp" && r.Method == http.MethodPost {
		b.forwardManagedMCP(w, r)
		return
	}
	if r.URL.Path == "/_state" && r.Method == http.MethodGet {
		b.stateStream(w, r)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost || !b.allowedPath(r.URL.Path) {
		writeBrokerError(w, http.StatusForbidden, "broker_operation_forbidden", "Operation is not available through the agent portal broker")
		return
	}
	limit := int64(brokerBodyLimit)
	if strings.Contains(r.URL.Path, "/attachments/") {
		limit = 6 * 1024 * 1024
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, limit+1))
	if err != nil {
		writeBrokerError(w, http.StatusBadRequest, "broker_body_invalid", "Could not read broker request")
		return
	}
	if int64(len(raw)) > limit {
		writeBrokerError(w, http.StatusRequestEntityTooLarge, "broker_body_too_large", "Broker request is too large")
		return
	}
	if len(strings.TrimSpace(string(raw))) == 0 {
		raw = []byte("{}")
	}
	if !json.Valid(raw) {
		writeBrokerError(w, http.StatusBadRequest, "broker_body_invalid", "Broker request must be JSON")
		return
	}
	if b.requiresReceivePlanePolicy(r.URL.Path, raw) && !b.session.signedReceivePlaneEnabled() {
		writeBrokerError(w, http.StatusForbidden, "broker_receive_forbidden", "Receive-side operations are disabled by signed policy")
		return
	}
	if strings.Contains(r.URL.Path, "/receiver/") && !b.session.signedReceiverEnabled() {
		writeBrokerError(w, http.StatusForbidden, "broker_receiver_forbidden", "Automatic receiver is disabled by signed policy")
		return
	}
	if strings.HasSuffix(r.URL.Path, "/receiver/native") || strings.HasSuffix(r.URL.Path, "/receiver/register") {
		var identity struct {
			NativeID string `json:"native_session_id"`
		}
		_ = json.Unmarshal(raw, &identity)
		if b.session.Engine == "kimi" && identity.NativeID != "" && !validKimiNativeID(identity.NativeID) {
			writeBrokerError(w, 400, "native_identity_invalid", "Kimi native session identity must be session_<UUID>")
			return
		}
		report := strings.HasSuffix(r.URL.Path, "/receiver/native")
		if identity.NativeID == "" && report {
			// SessionStart fires once. A transcript picked while a headless
			// delivery turn held its writer stays pending, and the receiver's
			// identity polls claim it once that turn ends.
			b.nativeMu.Lock()
			if b.pendingNativeID != "" {
				_ = b.claimPendingWriterLocked()
			}
			b.nativeMu.Unlock()
		} else if needsNativeWriter(identity.NativeID) {
			b.nativeMu.Lock()
			if err := b.claimNativeWriterLocked(identity.NativeID); err != nil {
				if report {
					b.pendingNativeID = identity.NativeID
				}
				b.nativeMu.Unlock()
				writeNativeWriterError(w, err)
				return
			}
			if report {
				b.pendingNativeID = ""
			} else if identity.NativeID == b.pendingNativeID {
				// A receiver that learned the transcript natively (Grok's
				// queue) claimed the pending writer with its registration.
				b.nativeID, b.pendingNativeID = identity.NativeID, ""
			}
			b.nativeMu.Unlock()
		}
	}
	if strings.HasSuffix(r.URL.Path, "/watchdog/activity") {
		var note struct {
			Failure    string `json:"failure"`
			SessionEnd bool   `json:"session_end"`
			NativeID   string `json:"native_session_id"`
		}
		_ = json.Unmarshal(raw, &note)
		b.nativeMu.Lock()
		nativeID := b.nativeID
		b.nativeMu.Unlock()
		if b.session.watchdog != nil && note.Failure != "" && (note.NativeID == "" || note.NativeID == nativeID) {
			b.session.watchdog.mu.Lock()
			b.session.watchdog.failure = note.Failure
			b.session.watchdog.mu.Unlock()
		}
		if note.SessionEnd {
			// Local observation only. Finish carries the retained cause; hooks
			// cannot hold native shutdown hostage to an API request.
			_ = json.NewEncoder(w).Encode(map[string]bool{"recorded": true})
			return
		}
		if b.watchdogActivity(w, raw, r.Header.Get(WatchdogObservationHeader)) {
			return
		}
	}
	if strings.HasSuffix(r.URL.Path, "/receiver/native") {
		var input struct {
			NativeID string `json:"native_session_id"`
			// A SessionStart report asks for the plan brief (card #2, L3);
			// identity polls do not, so they never pay for the read.
			Plan bool `json:"plan"`
		}
		_ = json.Unmarshal(raw, &input)
		if input.NativeID != "" && !validNativeIdentity(b.session.Engine, input.NativeID) {
			writeBrokerError(w, 400, "native_identity_invalid", "Native session identity must be a UUID")
			return
		}
		b.nativeMu.Lock()
		if input.NativeID != "" {
			b.nativeID = input.NativeID
			b.nativeReportedID, b.nativeReportedAt = input.NativeID, time.Now()
			b.observeClaudeTurnLocked()
		}
		id := b.nativeID
		if b.pendingNativeID != "" {
			// Native now runs the pending transcript; never report the old one.
			id = ""
		}
		b.nativeMu.Unlock()
		reply := map[string]string{"native_session_id": id}
		if input.Plan && input.NativeID != "" {
			if digest, brief := b.nativePlanBrief(input.NativeID); digest != "" {
				reply["plan_brief_digest"], reply["plan_brief"] = digest, brief
			}
		}
		_ = json.NewEncoder(w).Encode(reply)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/receiver/plan-approval") {
		_ = json.NewEncoder(w).Encode(map[string]string{"note": b.planApprovalNote()})
		return
	}
	if strings.HasSuffix(r.URL.Path, "/receiver/channel-deliver") {
		b.channelDeliver(w, r, raw)
		return
	}
	if strings.HasSuffix(r.URL.Path, "/receiver/activity-hook") {
		b.activityHook(w, raw)
		return
	}
	if op, ok := isAccountRoute(r.URL.Path); ok {
		b.accountRequest(w, r, op, raw)
		return
	}
	// Long polls may wait 25 seconds. A 35-second ceiling also bounds a
	// response that sends headers and then stalls its body indefinitely.
	requestCtx, cancel := context.WithTimeout(b.ctx, 35*time.Second)
	b.requestMu.Lock()
	b.requestSeq++
	requestID := b.requestSeq
	b.requests[requestID] = cancel
	b.requestMu.Unlock()
	stopRequestCancel := context.AfterFunc(r.Context(), cancel)
	defer func() {
		stopRequestCancel()
		cancel()
		b.requestMu.Lock()
		delete(b.requests, requestID)
		b.requestMu.Unlock()
	}()
	if strings.Contains(r.URL.Path, "/agent-messaging/claims/") && portalStateRequired(b.session.BaseURL) {
		b.session.mu.Lock()
		proof := b.session.nativeState
		b.session.mu.Unlock()
		live := false
		if proof != nil {
			_, _, live = proof.Snapshot(nil)
		}
		if !live {
			if refusal := b.sessionRefusal(requestCtx); refusal != nil {
				// Waiting for the attachment cannot help when the server refuses
				// the session itself (an ineligible host, a closed window, an
				// ended session). Name that refusal instead of the retryable 503.
				extra := map[string]any{}
				for key, value := range refusal.Extra {
					extra[key] = value
				}
				extra["not_sent"] = true
				writeBrokerErrorExtra(w, refusal.Status, refusal.Code, "Not sent; no claim was changed. "+refusal.Message, extra)
				return
			}
			writeBrokerError(w, 503, "native_attachment_unavailable", "Native process attachment is reconnecting")
			return
		}
	}
	var output json.RawMessage
	err = b.session.bridgeJSON(requestCtx, http.MethodPost, r.URL.Path, json.RawMessage(raw), &output)
	if err != nil {
		var portalErr *PortalError
		if errors.As(err, &portalErr) {
			if seconds := int(portalErr.RetryAfter / time.Second); seconds > 0 {
				w.Header().Set("Retry-After", strconv.Itoa(seconds))
			}
			writeBrokerErrorExtra(w, portalErr.Status, portalErr.Code, portalErr.Message, portalErr.Extra)
			return
		}
		writeBrokerError(w, http.StatusBadGateway, "broker_upstream_unavailable", "Portal relay is unavailable")
		return
	}
	b.session.observeClaim(r.URL.Path, output)
	// Receiver binding may restore a transcript's original name after a picker
	// launch. Cache only an authenticated self response, never caller hints.
	if strings.HasSuffix(r.URL.Path, "/agent-messaging/self") {
		b.session.observeIdentity(output)
		b.session.observePlan(output)
	}
	if strings.HasSuffix(r.URL.Path, "/receiver/register") {
		var registration struct {
			Identity json.RawMessage `json:"identity"`
		}
		if json.Unmarshal(output, &registration) == nil {
			b.session.observeIdentity(registration.Identity)
		}
	}
	if len(output) == 0 {
		output = json.RawMessage(`{}`)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(output)
}

// sessionRefusal asks the server, read-only, whether it still accepts this
// session while its native attachment is down. It returns the server's refusal
// when waiting for the attachment cannot help, and nil for anything else
// (accepted, unreachable, temporary), which keeps the reconnect wait.
func (b *Broker) sessionRefusal(ctx context.Context) *PortalError {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	var ignored json.RawMessage
	err := b.session.bridgeJSON(ctx, http.MethodPost, "/host/agent-sessions/"+url.PathEscape(b.session.ID)+"/agent-messaging/self", map[string]any{}, &ignored)
	var refusal *PortalError
	if !errors.As(err, &refusal) {
		return nil
	}
	switch refusal.Status {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone:
		return refusal
	}
	if isTerminalBridgeError(err) {
		return refusal
	}
	return nil
}

// requiresReceivePlanePolicy reports whether a path pulls peer content toward
// this session, and so needs a receive grant.
//
// `receive_capable` is sniffed only to decide whether the gate *applies*, never
// to satisfy it: the body is authored by the same MCP process the gate defends
// against. The send side -- including direct messages and requests -- is not listed
// here, so opening a rendezvous never needs the receive grant.
func (b *Broker) requiresReceivePlanePolicy(path string, body json.RawMessage) bool {
	if b == nil || b.session == nil {
		return true
	}
	sessionBase := "/host/agent-sessions/" + url.PathEscape(b.session.ID)
	messagingBase := sessionBase + "/agent-messaging/"
	if path == messagingBase+"deliveries/claim" {
		return true
	}
	// The mailbox peek reports only who is waiting, never a body -- but on a
	// host configured not to receive, an agent that cannot answer has no use
	// for a ring, and the existence of a caller is itself inbound signal.
	if path == messagingBase+"mailbox" || path == messagingBase+"rooms/read" || path == messagingBase+"chats/read" {
		return true
	}
	if path == messagingBase+"bind" {
		var request map[string]any
		if json.Unmarshal(body, &request) == nil {
			receiveCapable, _ := request["receive_capable"].(bool)
			return receiveCapable
		}
		return false
	}
	if !strings.HasPrefix(path, messagingBase+"deliveries/") {
		return false
	}
	rest := strings.TrimPrefix(path, messagingBase+"deliveries/")
	messageID, operation, ok := strings.Cut(rest, "/")
	return ok && safeID(messageID) && !strings.Contains(operation, "/") && (operation == "renew" || operation == "ack")
}

func (b *Broker) allowedPath(path string) bool {
	sessionBase := "/host/agent-sessions/" + url.PathEscape(b.session.ID)
	if path == sessionBase+"/attachments" || path == sessionBase+"/attachments/get" {
		return true
	}
	if rest := strings.TrimPrefix(path, sessionBase+"/attachments/"); rest != path {
		id, op, ok := strings.Cut(rest, "/")
		if ok && safeID(id) && (op == "chunks" || op == "seal") {
			return true
		}
	}
	if path == sessionBase+"/activity" || path == sessionBase+"/watchdog/activity" || path == sessionBase+"/heartbeat" || path == sessionBase+"/events" || path == sessionBase+"/commands/claim" {
		return true
	}
	for _, op := range []string{"register", "heartbeat", "stop", "ack", "status", "claim", "native", "activity-hook", "channel-deliver", "plan-approval"} {
		if path == sessionBase+"/receiver/"+op {
			return true
		}
	}
	messagingBase := sessionBase + "/agent-messaging/"
	if rest := strings.TrimPrefix(path, messagingBase+"chats/"); rest != path {
		roomID, tail, ok := strings.Cut(rest, "/")
		if ok && safeID(roomID) {
			if tail == "attachments" || tail == "attachments/get" {
				return true
			}
			if files := strings.TrimPrefix(tail, "attachments/"); files != tail {
				id, op, found := strings.Cut(files, "/")
				if found && safeID(id) && (op == "chunks" || op == "seal") {
					return true
				}
			}
		}
	}
	for _, operation := range []string{
		"reboot/prepare", "reboot/arm", "reboot/status", "reboot/restore", "reboot/disarm",
		"work-state", "quota/get", "provider-account/status", "provider-account/switch", "watchdog/get", "watchdog/enable", "watchdog/disable", "watchdog/finish",
		"spawn", "spawn-status", "stop", "insecure-enable", "insecure-revoke",
		"advisor/ask", "advisor/close", "advisor/status",
		"list", "self", "translate", "send", "reply", "wait", "message", "digest", "processed", "cancel", "bind", "mailbox", "deliveries/claim",
		"chats/list", "chats/read", "chats/send",
		"git/remote", "context/get", "context/update", "rooms/list", "rooms/read", "rooms/send", "claims/acquire", "claims/status", "claims/release",
		"workflows/create", "workflows/revise", "workflows/archive", "workflows/run-create", "workflows/run-control", "workflows/run-current",
		"workflows/invite", "workflows/membership", "workflows/task-claim", "workflows/task-update", "workflows/run-note", "workflows/run-finish", "workflows/run-evaluate",
		"groups/list", "groups/create", "groups/detail", "groups/delete", "subscribe", "unsubscribe", "subscriptions", "publish",
		"conf/open", "conf/list", "conf/invite", "conf/join", "conf/roster", "conf/say", "conf/dispatch", "conf/adjourn",
	} {
		if path == messagingBase+operation {
			return true
		}
	}
	if strings.HasPrefix(path, messagingBase+"deliveries/") {
		rest := strings.TrimPrefix(path, messagingBase+"deliveries/")
		messageID, operation, ok := strings.Cut(rest, "/")
		if ok && safeID(messageID) && !strings.Contains(operation, "/") && (operation == "renew" || operation == "ack") {
			return true
		}
	}
	const ackBase = "/host/agent-commands/"
	if !strings.HasPrefix(path, ackBase) || !strings.HasSuffix(path, "/ack") {
		return false
	}
	messageID := strings.TrimSuffix(strings.TrimPrefix(path, ackBase), "/ack")
	return safeID(messageID) && !strings.Contains(messageID, "/")
}

func (b *Broker) ActivateEnvironment() func() {
	if b == nil {
		return func() {}
	}
	_ = authnotice.Prime(b.session.Engine, b.session.ID)
	_ = contentnotice.Prime(b.session.Engine, b.session.ID)
	return swapPortalEnvironment(map[string]*string{
		envLaunchName:    &b.session.LaunchName,
		envSocket:        &b.socketPath,
		envSessionID:     &b.session.ID,
		envEngine:        &b.session.Engine,
		envBaseURL:       nil,
		envBridgeToken:   nil,
		envCABundle:      nil,
		envAllowInsecure: nil,
	})
}

// CodexMCPOverrides returns `-c` arguments that hand this broker's address to
// the `cxx-agent` MCP server.
//
// Codex does not pass its own environment to stdio MCP servers, so the server
// starts with neither CXX_AGENT_PORTAL_SOCKET nor CXX_AGENT_PORTAL_SESSION_ID
// and exits immediately with "agent messaging is available only inside a
// managed cdx/clx lifecycle". Codex reports nothing about it, so the agent_*
// tools are simply absent and the model concludes the bus does not exist.
// Setting the server's `env` table per launch is the only place the values are
// known: they are created by this broker, one directory per lifecycle.
//
// Nothing secret travels here. The socket path and the session id are
// capability *names*; the bridge token stays inside this process, and the
// socket itself is the 0700-directory-guarded capability.
func (b *Broker) CodexMCPOverrides(headless bool) []string {
	if b == nil || strings.TrimSpace(b.socketPath) == "" || b.session == nil {
		return nil
	}
	args := []string{}
	if headless {
		// A peer delivery has no human at the terminal, and Codex routes MCP
		// tool calls through an elicitation addressed to `approvals_reviewer`.
		// Unset, that is the user before 0.180; from 0.180 it is automatic
		// review for an OpenAI workspace-write session and the user otherwise.
		// With the user as reviewer nobody answers, and every agent_* call
		// comes back as "user cancelled MCP tool call". Automatic review
		// is the reviewer Codex provides for exactly this case; it changes who
		// answers the prompt, not the sandbox boundary. Interactive lifecycles
		// deliberately get no override and keep their own reviewer.
		// Every field is required, and every one is false: an unattended run
		// already cannot answer a prompt, which is what `approval_policy =
		// "never"` means for it. Spelling it out granularly changes only the
		// MCP category, which otherwise auto-cancels instead of proceeding.
		// This does not widen the sandbox — that is `sandbox_mode`, untouched.
		args = append(args, "-c", `approval_policy={granular={sandbox_approval=false,rules=false,mcp_elicitations=false,request_permissions=false,skill_approval=false}}`)
	}
	return append(args,
		"-c",
		// The server name is a TOML *bare* key here on purpose. Quoting it
		// makes Codex's dotted-path parser address a different table, which
		// then has no `command` and fails the whole config with
		// "invalid transport in `mcp_servers.\"cxx-agent\"`". Bare merges into
		// the baked `[mcp_servers.cxx-agent]` and only adds `env`.
		fmt.Sprintf(
			"mcp_servers.%s.env={%s=%s,%s=%s,%s=%s,%s=%s}",
			mcpServerName,
			envSocket, tomlQuote(b.socketPath),
			envSessionID, tomlQuote(b.session.ID),
			envEngine, tomlQuote(b.session.Engine),
			"CODEX_HOME", tomlQuote(os.Getenv("CODEX_HOME")),
		),
	)
}

// tomlQuote renders a TOML basic string. Only the escapes TOML requires for a
// path or an opaque id are handled; anything containing a control character is
// rejected upstream by refusing to emit the override at all.
func tomlQuote(value string) string {
	var out strings.Builder
	out.WriteByte('"')
	for _, r := range value {
		switch r {
		case '"':
			out.WriteString(`\"`)
		case '\\':
			out.WriteString(`\\`)
		default:
			out.WriteRune(r)
		}
	}
	out.WriteByte('"')
	return out.String()
}

// ScrubEnvironment prevents a nested cxx launch or failed broker startup from
// inheriting an outer agent session's local socket capability.
func ScrubEnvironment() func() {
	return swapPortalEnvironment(map[string]*string{
		envLaunchName:    nil,
		envSocket:        nil,
		envSessionID:     nil,
		envEngine:        nil,
		envBaseURL:       nil,
		envBridgeToken:   nil,
		envCABundle:      nil,
		envAllowInsecure: nil,
	})
}

func swapPortalEnvironment(values map[string]*string) func() {
	type prior struct {
		value string
		set   bool
	}
	previous := make(map[string]prior, len(values))
	for key, value := range values {
		old, ok := os.LookupEnv(key)
		previous[key] = prior{value: old, set: ok}
		if value == nil {
			_ = os.Unsetenv(key)
		} else {
			_ = os.Setenv(key, *value)
		}
	}
	return func() {
		for key, old := range previous {
			if old.set {
				_ = os.Setenv(key, old.value)
			} else {
				_ = os.Unsetenv(key)
			}
		}
	}
}

func (b *Broker) Close() error {
	if b == nil {
		return nil
	}
	b.closeOnce.Do(func() {
		var closeErr error
		b.cancel()
		b.requestMu.Lock()
		for _, cancelRequest := range b.requests {
			cancelRequest()
		}
		b.requestMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if shutdownErr := b.server.Shutdown(ctx); shutdownErr != nil {
			// Shutdown does not force active long-poll handlers closed when its
			// context expires. Close cancels those request contexts before the
			// socket directory is removed.
			closeErr = b.server.Close()
		}
		b.nativeMu.Lock()
		if b.nativeLock != nil {
			b.nativeLock.Release()
			b.nativeLock = nil
		}
		b.nativeMu.Unlock()
		_ = b.listener.Close()
		if b.registryPath != "" {
			_ = os.Remove(b.registryPath)
		}
		if removeErr := os.RemoveAll(b.dir); closeErr == nil {
			closeErr = removeErr
		}
		b.recordCloseError(closeErr)
	})
	return b.recordedCloseError()
}

func (b *Broker) recordCloseError(err error) {
	if err == nil {
		return
	}
	b.closeMu.Lock()
	defer b.closeMu.Unlock()
	if b.closeErr == nil {
		b.closeErr = err
	}
}

func (b *Broker) recordedCloseError() error {
	b.closeMu.Lock()
	defer b.closeMu.Unlock()
	return b.closeErr
}

func newUnixHTTPClient(socketPath string, timeout time.Duration) *http.Client {
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", socketPath)
		},
		MaxIdleConns:          2,
		IdleConnTimeout:       30 * time.Second,
		ResponseHeaderTimeout: timeout,
	}
	return &http.Client{Transport: transport, Timeout: timeout}
}

func writeBrokerError(w http.ResponseWriter, status int, code, message string) {
	writeBrokerErrorExtra(w, status, code, message, nil)
}

// writeBrokerErrorExtra keeps the server's structured error fields, such as
// claim_connection, so the model-facing MCP error still carries them.
func writeBrokerErrorExtra(w http.ResponseWriter, status int, code, message string, extra map[string]any) {
	body := map[string]any{}
	for key, value := range extra {
		body[key] = value
	}
	body["status"], body["code"], body["message"] = "error", code, message
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// The existing private broker supplies native scope; no bridge secret enters model env or tool arguments.
func (b *Broker) forwardManagedMCP(w http.ResponseWriter, r *http.Request) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, 16*1024*1024+1))
	if err != nil || len(raw) > 16*1024*1024 || !json.Valid(raw) {
		writeBrokerError(w, 400, "broker_body_invalid", "Invalid MCP body")
		return
	}
	ctx, cancel := context.WithTimeout(b.ctx, 120*time.Second)
	defer cancel()
	stop := context.AfterFunc(r.Context(), cancel)
	defer stop()
	ctx, endRequest, err := b.session.beginBridgeRequest(ctx, false)
	if err != nil {
		var failure *PortalError
		if errors.As(err, &failure) {
			writeBrokerError(w, failure.Status, failure.Code, failure.Message)
		} else {
			writeBrokerError(w, 502, "broker_request_failed", "MCP session unavailable")
		}
		return
	}
	defer endRequest()
	b.session.mu.Lock()
	id, token, base := b.session.ID, b.session.BridgeToken, b.session.BaseURL
	generation := b.session.registrationGeneration
	b.session.mu.Unlock()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/mcp", bytes.NewReader(raw))
	if err != nil {
		writeBrokerError(w, 502, "broker_request_failed", "MCP request unavailable")
		return
	}
	req.Header.Set("Authorization", r.Header.Get("Authorization"))
	req.Header.Set("X-Engine", b.session.Engine)
	req.Header.Set("X-Agent-Session-Id", id)
	req.Header.Set("X-Agent-Bridge-Token", token)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	res, err := b.session.http.Do(req)
	if err != nil {
		writeBrokerError(w, 502, "broker_request_failed", "MCP request failed")
		return
	}
	defer res.Body.Close()
	// A bridge proof can expire either before dispatch or during the response
	// proof after a mutation. Renew the same registration for the next call, but
	// never replay this opaque MCP operation on the strength of an error code.
	var response io.Reader = res.Body
	if res.StatusCode == http.StatusUnauthorized {
		body, readErr := httpguard.ReadLimit(res.Body, 16*1024*1024)
		response = bytes.NewReader(body)
		var failure struct {
			Code  string `json:"code"`
			Error *struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if readErr == nil && json.Unmarshal(body, &failure) == nil {
			code := failure.Code
			if code == "" && failure.Error != nil {
				code = failure.Error.Code
			}
			if code == "agent_bridge_expired" {
				b.session.rememberTerminal(b.session.recoverRegistration(ctx, generation, false))
			}
		}
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	// A busy refusal's delay is the one response header the adapter uses.
	// Pass only a bounded delta-seconds value.
	if seconds, err := strconv.Atoi(res.Header.Get("Retry-After")); res.StatusCode == http.StatusTooManyRequests && err == nil && seconds >= 1 && seconds <= 3600 {
		w.Header().Set("Retry-After", strconv.Itoa(seconds))
	}
	w.WriteHeader(res.StatusCode)
	_, _ = io.Copy(w, io.LimitReader(response, 16*1024*1024))
}

// needsNativeWriter reports whether this wrapper must own the native writer
// lock for a reported transcript. A daemon child or reboot resume runs under
// its parent's lock for that exact transcript.
func needsNativeWriter(nativeID string) bool {
	if nativeID == "" || !(isCanonicalUUID(nativeID) || validKimiNativeID(nativeID)) || os.Getenv("CXX_AGENT_MESSAGING_MESSAGE_ID") != "" {
		return false
	}
	daemonOwnsWriter := nativeID == os.Getenv("CXX_DAEMON_NATIVE_WRITER_ID") && os.Getenv("CXX_DAEMON_OPERATION_ID") != "" && os.Getenv("CXX_DAEMON_CLAIM_ID") != ""
	return !daemonOwnsWriter && !(nativeID == os.Getenv("CXX_REBOOT_WRITER_ID") && os.Getenv("CXX_REBOOT_REQUEST_ID") != "")
}

// claimNativeWriterLocked takes the transcript's writer lock, releasing the
// previous one: a /clear changes native identity but retains this wrapper
// owner. The caller holds nativeMu.
func (b *Broker) claimNativeWriterLocked(nativeID string) error {
	if b.lockedNativeID == nativeID {
		return nil
	}
	lock, err := nativewriter.Acquire(b.session.Engine, nativeID)
	if err != nil {
		return err
	}
	if b.nativeLock != nil {
		b.nativeLock.Release()
	}
	b.nativeLock = lock
	b.lockedNativeID = nativeID
	return nil
}

func (b *Broker) claimPendingWriterLocked() error {
	if err := b.claimNativeWriterLocked(b.pendingNativeID); err != nil {
		return err
	}
	b.nativeID, b.pendingNativeID = b.pendingNativeID, ""
	return nil
}

func writeNativeWriterError(w http.ResponseWriter, err error) {
	if errors.Is(err, ipc.ErrHeld) {
		writeBrokerError(w, http.StatusConflict, "native_session_busy", "Another wrapper owns this native session")
		return
	}
	writeBrokerError(w, http.StatusServiceUnavailable, "native_writer_unavailable", "Could not acquire the native session writer lock")
}
