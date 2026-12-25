// Package agentportal connects one supervised cxx lifecycle to the public
// agent portal. Host authentication is used only to register the lifecycle;
// every subsequent request uses the short-lived, session-scoped bridge token.
package agentportal

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/user"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipv4"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

const (
	envLaunchName          = "CXX_AGENT_NAME"
	envSocket              = "CXX_AGENT_PORTAL_SOCKET"
	envBaseURL             = "CXX_AGENT_PORTAL_BASE_URL"
	envSessionID           = "CXX_AGENT_PORTAL_SESSION_ID"
	envBridgeToken         = "CXX_AGENT_PORTAL_BRIDGE_TOKEN"
	envCABundle            = "CXX_AGENT_PORTAL_CA_BUNDLE"
	envAllowInsecure       = "CXX_AGENT_PORTAL_ALLOW_INSECURE"
	envEngine              = "CXX_AGENT_PORTAL_ENGINE"
	envMessagingAddress    = "CXX_AGENT_MESSAGING_ADDRESS"
	envMessagingGeneration = "CXX_AGENT_MESSAGING_BINDING_GENERATION"
	envMessagingContinuity = "CXX_AGENT_MESSAGING_CONTINUITY"
	envMessagingUpstream   = "CXX_AGENT_MESSAGING_UPSTREAM_SESSION_ID"
)

type StartInput struct {
	NativeArgs        []string
	Engine            string
	InvocationKind    string
	Resumed           bool
	UpstreamSessionID string
}

// ExplicitResumeSessionID extracts only an explicit canonical native session
// UUID from the wrapper's normalized resume argv. Picker/--last forms and
// arbitrary prompt text deliberately return empty so portal continuity never
// guesses at a native identity.
func ExplicitResumeSessionID(args []string) string {
	if len(args) == 0 {
		return ""
	}
	var candidate string
	switch {
	case (args[0] == "resume" || args[0] == "--resume" || args[0] == "-r") && len(args) > 1:
		candidate = strings.TrimSpace(args[1])
	case strings.HasPrefix(args[0], "--resume="):
		candidate = strings.TrimSpace(strings.TrimPrefix(args[0], "--resume="))
	}
	if !isCanonicalUUID(candidate) {
		return ""
	}
	// `--resume X --fork-session` starts a new transcript from X's history; it
	// must not take X's address and name (Codex `fork` and Grok forks never do).
	for _, arg := range args {
		if arg == "--" {
			break
		}
		if arg == "--fork-session" {
			return ""
		}
	}
	return candidate
}

// NativeResumeSessionID extracts only a canonical explicit native ID using
// dispatch boundaries. Picker titles and forks cannot prove prior identity.
func NativeResumeSessionID(engine string, args []string) string {
	candidate := ""
	if engine == "kimi" {
		candidate = kimiResumeID(args)
	} else if engine == "grok" {
		// A worktree never opens the source in place: native forks it into a
		// new session there (--resume and --load, on 1.0.112 and 1.0.116 alike).
		if nativeargs.Has(engine, args, "--fork", "--fork-session", "--worktree") {
			return ""
		}
		candidate = nativeargs.Value(engine, args, "--resume", "--load")
	} else if engine == "codex" {
		cmd, at := nativeargs.CodexSessionCommand(args)
		if cmd != "resume" {
			return ""
		}
		for i := at + 1; i < len(args); i++ {
			if args[i] == "--" {
				if i+1 < len(args) {
					candidate = args[i+1]
				}
				break
			}
			if strings.HasPrefix(args[i], "-") {
				i = nativeargs.ValueEnd(engine, args, i)
				continue
			}
			candidate = args[i]
			break
		}
	} else {
		return ""
	}
	candidate = strings.TrimSpace(candidate)
	if (engine == "kimi" && !validKimiNativeID(candidate)) || (engine != "kimi" && !isCanonicalUUID(candidate)) {
		return ""
	}
	return candidate
}

type Session struct {
	state         *communicator.StateClient
	nativeState   *communicator.StateClient
	stateUsed     bool
	stateReady    chan struct{}
	stateRefused  chan struct{}
	claimsChanged chan struct{}
	activeClaims  map[string]bool
	scopeContext  json.RawMessage
	watchdog      *watchdogFeed
	peerDelivery  bool
	LaunchName    string
	// renamedFrom is the launch name this identity lost to another agent after
	// its 24-hour quarantine; the agent is told to rename and announce it.
	renamedFrom            string
	ID                     string
	BridgeToken            string
	BaseURL                string
	CABundlePath           string
	AllowInsecure          bool
	Engine                 string
	hostAPIKey             string
	http                   *http.Client
	registrationBody       map[string]any
	registrationGeneration uint64
	messagingRecovery      bool
	messagingConfigPath    string
	channelReceiveAllowed  bool
	listenAllowed          bool
	receiverAllowed        bool
	localBroker            bool
	mu                     sync.Mutex
	finishMu               sync.Mutex
	recoveryDone           chan struct{}
	pendingRegistration    bool
	registrationStatus     int
	closing                bool
	finished               bool
	terminalErr            error
	requestContext         context.Context
	cancelRequests         context.CancelFunc
	retryAttemptTimeout    time.Duration
	// finishObservation is the newest failure report no server acknowledged;
	// Finish carries it as watchdog_observation (observations.go).
	finishObservation map[string]any
	// Watchdog wire features this server advertised (cxx 0.9.223): the
	// registration answer's capabilities.watchdog_observation_v1 and a
	// watchdog snapshot's failure_account_v1 / watchdog_observation_v1.
	// Sticky once seen; guarded by mu. See watchdogFeatures.
	watchdogFeatures watchdogFeatures
}

type PortalError struct {
	Status  int
	Code    string
	Message string
	Path    string
	// Extra holds the server's structured error fields beyond message and code
	// (claim_connection, claim_ids, ...); the broker passes them on unchanged.
	Extra map[string]any
	// RetryAfter is the server's Retry-After hint, zero without one.
	RetryAfter time.Duration
}

// portalErrorExtra returns a failure body's fields other than the envelope,
// message, code and type, from the top level or a nested error object.
func portalErrorExtra(raw []byte) map[string]any {
	var fields map[string]any
	if json.Unmarshal(raw, &fields) != nil {
		return nil
	}
	if nested, ok := fields["error"].(map[string]any); ok {
		// The owner's outage object sits beside its error envelope.
		if connection, present := fields["connection"]; present {
			nested["connection"] = connection
		}
		fields = nested
	}
	for _, key := range []string{"status", "message", "code", "type", "error"} {
		delete(fields, key)
	}
	if len(fields) == 0 {
		return nil
	}
	return fields
}

func (e *PortalError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("agent portal %s: %s (%s)", e.Path, e.Message, e.Code)
	}
	return fmt.Sprintf("agent portal %s: HTTP %d: %s", e.Path, e.Status, e.Message)
}

type ClaimedMessage struct {
	MessageID  string  `json:"message_id"`
	Sequence   int64   `json:"sequence"`
	Kind       string  `json:"kind"`
	PromptID   *string `json:"prompt_id"`
	Content    string  `json:"content"`
	Attempts   int     `json:"attempts"`
	LeaseOwner string  `json:"lease_owner"`
	CreatedAt  string  `json:"created_at"`
}

type registerResponse struct {
	RenamedFrom  string          `json:"renamed_from"`
	ScopeContext json.RawMessage `json:"scope_context"`
	Enabled      bool            `json:"enabled"`
	SessionID    string          `json:"session_id"`
	BridgeToken  string          `json:"bridge_token"`
	ExpiresAt    string          `json:"expires_at"`
	AgentAddress *struct {
		Name              string `json:"name"`
		Address           string `json:"address"`
		BindingGeneration int    `json:"binding_generation"`
	} `json:"agent_address,omitempty"`
	Capabilities struct {
		WatchdogObservationV1 bool `json:"watchdog_observation_v1"`
	} `json:"capabilities"`
}

type claimResponse struct {
	Message *ClaimedMessage `json:"message"`
}

// Start registers the current root lifecycle. A disabled portal is a normal
// no-op. Transient startup failures return both a pending Session and an error:
// the existing private broker and heartbeat can admit that same identity later
// but messaging-enabled providers still require confirmed admission before launch.
func Start(parent context.Context, cfg *config.Config, input StartInput) (*Session, error) {
	if cfg == nil {
		return nil, errors.New("agent portal: wrapper config is nil")
	}
	client, err := newHTTPClient(cfg.Orchestrator.CABundlePath, cfg.Orchestrator.AllowInsecure, 8*time.Second)
	if err != nil {
		return nil, err
	}
	cwd, err := launchCwd(input.Engine, input.NativeArgs)
	if err != nil {
		return nil, fmt.Errorf("agent portal: determine cwd: %w", err)
	}
	username := currentUsername()
	peerAddress := strings.TrimSpace(os.Getenv(envMessagingAddress))
	upstreamSessionID := strings.TrimSpace(input.UpstreamSessionID)
	if peerAddress != "" {
		input.InvocationKind = "peer_delivery"
		if value := strings.TrimSpace(os.Getenv(envMessagingUpstream)); value != "" {
			upstreamSessionID = value
		}
		input.Resumed = upstreamSessionID != ""
	}
	body := map[string]any{
		"engine":               input.Engine,
		"adapter_capabilities": LaunchCapabilities(),
		"username":             username,
		"cwd":                  cwd,
		"workspace":            captureWorkspace(parent, cwd),
		"invocation_kind":      input.InvocationKind,
		"resumed":              input.Resumed,
		"upstream_session_id":  emptyToNil(upstreamSessionID),
	}
	if model := supervisorModel(cfg, input); model != "" {
		body["adapter_capabilities"].(map[string]any)["supervisor_model"] = model
		body["adapter_capabilities"].(map[string]any)["supervisor_model_scope"] = "launch_configuration"
	}
	// The server verifies this lease against the authenticated host and engine.
	if lease := os.Getenv("CXX_PROVIDER_SESSION_ID"); lease != "" {
		body["provider_session_id"] = lease
	}
	if peerAddress != "" {
		body["agent_address"] = peerAddress
		if messageID, claimID := os.Getenv("CXX_AGENT_MESSAGING_MESSAGE_ID"), os.Getenv("CXX_AGENT_MESSAGING_CLAIM_ID"); messageID != "" && claimID != "" {
			body["delivery_message_id"], body["delivery_claim_id"] = messageID, claimID
		}
		if generation, parseErr := strconv.Atoi(strings.TrimSpace(os.Getenv(envMessagingGeneration))); parseErr == nil && generation >= 0 {
			body["binding_generation"] = generation
		}
		if continuity := strings.TrimSpace(os.Getenv(envMessagingContinuity)); continuity == "native" || continuity == "reset" {
			body["continuity"] = continuity
		}
	}
	if rebootID := os.Getenv("CXX_REBOOT_REQUEST_ID"); rebootID != "" {
		body["resumed"] = true
		body["reboot_request_id"] = rebootID
		body["reboot_boot_id"] = os.Getenv("CXX_REBOOT_BOOT_ID")
		body["upstream_session_id"] = os.Getenv(envMessagingUpstream)
	}
	sessionID := newUUID()
	bridgeToken, err := newBridgeToken()
	if err != nil {
		return nil, err
	}
	if operation := os.Getenv("CXX_DAEMON_OPERATION_ID"); operation != "" {
		body["daemon_operation_id"] = operation
		body["daemon_claim_id"] = os.Getenv("CXX_DAEMON_CLAIM_ID")
	}
	body["session_id"] = sessionID
	body["bridge_token"] = bridgeToken
	ca := ""
	if cfg.Orchestrator.CABundlePath != nil {
		ca = strings.TrimSpace(*cfg.Orchestrator.CABundlePath)
	}
	session := &Session{
		ID:                     sessionID,
		BridgeToken:            bridgeToken,
		BaseURL:                strings.TrimRight(cfg.Orchestrator.BaseURL, "/"),
		CABundlePath:           ca,
		AllowInsecure:          cfg.Orchestrator.AllowInsecure,
		Engine:                 input.Engine,
		peerDelivery:           input.InvocationKind == "peer_delivery",
		hostAPIKey:             cfg.Orchestrator.APIKey,
		http:                   client,
		registrationBody:       body,
		registrationGeneration: 1,
		messagingRecovery:      cfg.AgentMessaging.Enabled,
		messagingConfigPath:    cfg.SourcePath(),
		// Receive-side Channel access is derived from both the signed config's
		// engine and policy, never from child-provided environment or MCP input.
		channelReceiveAllowed: signedChannelReceiveAllowed(cfg, input.Engine),
		listenAllowed:         signedListenAllowed(cfg),
		receiverAllowed:       cfg.AgentMessaging.ReceiverEnabled,
	}

	var response registerResponse
	var registerErr error
	register := func() {
		registerErr = retryAmbiguous(parent, 8*time.Second, func(ctx context.Context) error {
			return doJSON(ctx, client, strings.TrimRight(cfg.Orchestrator.BaseURL, "/"), http.MethodPost, "/host/agent-sessions", body, cfg.Orchestrator.APIKey, "", &response)
		})
	}
	register()
	// Stopping a session with mail waiting lets the host daemon resume the same
	// conversation headlessly to answer it, usually for well under a minute. An
	// operator resume in that window waits for the turn instead of failing.
	if !session.peerDelivery && headlessHolderBusy(registerErr) {
		fmt.Fprintln(os.Stderr, "agent portal: this conversation is still held by a headless delivery turn or a session that just disconnected; waiting for it to finish (Ctrl-C to abort)")
		for deadline := time.Now().Add(headlessHolderWait); headlessHolderBusy(registerErr) && time.Now().Before(deadline); {
			select {
			case <-parent.Done():
				return nil, parent.Err()
			case <-time.After(headlessHolderPoll):
			}
			register()
		}
	}
	if parent.Err() != nil && registerErr != nil {
		return nil, parent.Err()
	}
	if registerErr != nil {
		if parent.Err() == nil && isRetryableAmbiguous(registerErr) {
			// Preserve the preallocated identity after an ambiguous or transient
			// startup failure. Only the supervisor can retry host registration;
			// the native child receives the same private broker as a healthy run.
			session.pendingRegistration = true
			var apiErr *PortalError
			if errors.As(registerErr, &apiErr) {
				session.registrationStatus = apiErr.Status
			}
			return session, registerErr
		}
		return nil, registerErr
	}
	if !response.Enabled {
		return nil, nil
	}
	if response.SessionID != sessionID || response.BridgeToken != bridgeToken {
		return nil, errors.New("agent portal: registration returned a different bridge credential")
	}
	if response.AgentAddress != nil && response.AgentAddress.Address != "" {
		session.LaunchName = response.AgentAddress.Name
		if response.RenamedFrom != "" && response.RenamedFrom != response.AgentAddress.Name {
			session.renamedFrom = response.RenamedFrom
			fmt.Fprintf(os.Stderr, "agent portal: the name %s was reassigned after its 24-hour quarantine; this agent continues as %s (%s)\n", response.RenamedFrom, response.AgentAddress.Name, response.AgentAddress.Address)
		}
		body["agent_address"] = response.AgentAddress.Address
		body["binding_generation"] = response.AgentAddress.BindingGeneration
	}
	session.scopeContext = response.ScopeContext
	session.noteWatchdogFeatures(watchdogFeatures{observation: response.Capabilities.WatchdogObservationV1})
	return session, nil
}

var (
	// A state attachment that lasted this long was healthy.
	stateHealthyAfter = 10 * time.Second
	// A lost state stream is opened again somewhere within these windows.
	streamRetryFirst = 2 * time.Second
	streamRetryMax   = 15 * time.Second
	// A stream failing this long is probed over HTTP.
	stateProbeAfter    = 30 * time.Second
	headlessHolderWait = 3 * time.Minute
	headlessHolderPoll = 2 * time.Second
)

// headlessHolderBusy reports a refusal only because a daemon-launched delivery
// turn still holds the conversation, or a disconnected holder is inside the
// server's takeover grace; a live attached terminal is a real conflict.
func headlessHolderBusy(err error) bool {
	var portalErr *PortalError
	return errors.As(err, &portalErr) && portalErr.Code == "agent_messaging_address_busy" &&
		(portalErr.Extra["holder_invocation_kind"] == "peer_delivery" || portalErr.Extra["holder_detached"] == true)
}

func signedChannelReceiveAllowed(cfg *config.Config, sessionEngine string) bool {
	return cfg != nil &&
		sessionEngine == config.EngineClaude &&
		cfg.Engine == config.EngineClaude &&
		cfg.AgentMessaging.Enabled &&
		cfg.AgentMessaging.ChannelPreviewEnabled
}

// signedListenAllowed governs the model-initiated receive plane.
//
// Deliberately engine-neutral: unlike Channel, which pushes peer content into a
// Claude transcript with nobody having asked for it, `agent_listen` returns
// content in a tool result the model requested -- the same risk class as
// `agent_wait`, which is ungated today. Codex needs this path as much as Claude.
func signedListenAllowed(cfg *config.Config) bool {
	return cfg != nil && cfg.AgentMessaging.Enabled && cfg.AgentMessaging.ListenEnabled
}

// StartHeartbeat keeps the scoped bridge alive and makes offline detection
// useful without turning heartbeat failures into local-agent failures.
func (s *Session) StartHeartbeat(parent context.Context) func() {
	return s.startHeartbeat(parent, 15*time.Second)
}

func (s *Session) startHeartbeat(parent context.Context, interval time.Duration) func() {
	if s == nil {
		return func() {}
	}
	ctx, cancel := context.WithCancel(parent)
	done := make(chan struct{})
	go func() {
		defer close(done)
		delay := interval
		var streamFailingSince, lastStateProbe time.Time
		redial := backoff.New(streamRetryFirst, streamRetryMax)
		for {
			if ctx.Err() != nil {
				return
			}
			s.mu.Lock()
			wasPending := s.pendingRegistration
			s.mu.Unlock()
			attached := time.Now()
			stateErr := s.consumeState(ctx)
			_, _, _, stateUsed := s.stateView()
			if !stateUsed && errors.Is(stateErr, communicator.ErrStateUnsupported) {
				fmt.Fprintln(os.Stderr, "cxx agent portal:", stateErr)
				s.refuseState()
				return
			}
			if stateUsed {
				// The state stream reports a refused credential only as an
				// unavailable stream. A stream that keeps failing gets an HTTP
				// heartbeat probe, whose structured answer can recover the
				// registration (expired bridge, abandoned lifecycle) or end it.
				if time.Since(attached) >= stateHealthyAfter {
					streamFailingSince = time.Time{}
				} else if streamFailingSince.IsZero() {
					streamFailingSince = time.Now()
				} else if time.Since(streamFailingSince) >= stateProbeAfter && time.Since(lastStateProbe) >= stateProbeAfter {
					lastStateProbe = time.Now()
					probeCtx, probeCancel := context.WithTimeout(ctx, 6*time.Second)
					probeErr := s.Heartbeat(probeCtx, "", "")
					probeCancel()
					if probeErr == nil {
						streamFailingSince = time.Time{}
					}
					if ctx.Err() != nil || s.isInactive() || isTerminalBridgeError(probeErr) {
						return
					}
				}
				if time.Since(attached) >= backoff.Stable {
					redial = backoff.New(streamRetryFirst, streamRetryMax)
				}
				if !wait(ctx, redial.Next(0)) {
					return
				}
				continue
			}
			heartbeatCtx, heartbeatCancel := context.WithTimeout(ctx, 6*time.Second)
			err := s.Heartbeat(heartbeatCtx, "", "")
			heartbeatCancel()
			// Claim leases last 60 seconds: renew on every tick unless the
			// bridge is terminally gone, with per-claim budgets of their own.
			if err == nil || !isTerminalBridgeError(err) {
				s.renewActiveClaims(ctx)
			}
			if ctx.Err() != nil || s.isInactive() || isTerminalBridgeError(err) {
				return
			}
			if err == nil {
				if wasPending {
					// Open the required control attachment immediately after
					// recovery, rather than sleeping through the launch gate.
					continue
				}
				delay = interval
			}
			if !wait(ctx, max(delay, retryAfter(err))) {
				return
			}
			// Backing off past the interval would let held claims expire.
			if err != nil && delay < 4*interval && !s.hasActiveClaims() {
				delay *= 2
			}
		}
	}()
	return func() {
		cancel()
		select {
		case <-done:
		case <-time.After(time.Second):
		}
	}
}

func (s *Session) Heartbeat(ctx context.Context, status, relayAction string) error {
	return s.HeartbeatTurn(ctx, status, relayAction, nil)
}

// HeartbeatTurn is Heartbeat plus the turn the agent is currently inside.
//
// Passing nil leaves active_turn_id untouched, which is what every liveness
// beat wants. Passing a pointer sets it: a message ID while the agent executes
// an instruction, or an empty string to report that it has come back. That is
// the only signal separating "working on your instruction" from "stopped
// polling"; without it the portal calls both of them "Not listening".
func (s *Session) HeartbeatTurn(ctx context.Context, status, relayAction string, activeTurnID *string) error {
	if s != nil && strings.TrimSpace(relayAction) == "close" {
		s.mu.Lock()
		pending := s.pendingRegistration
		s.mu.Unlock()
		if pending {
			// The lifecycle closes its relay before Finish. A session that never
			// completed admission must not register solely to close that relay;
			// Finish can still end an ambiguously accepted initial registration.
			return nil
		}
	}
	body := map[string]any{}
	if strings.TrimSpace(status) != "" {
		body["status"] = strings.TrimSpace(status)
	}
	if strings.TrimSpace(relayAction) != "" {
		body["relay_action"] = strings.TrimSpace(relayAction)
	}
	if activeTurnID != nil {
		if turn := strings.TrimSpace(*activeTurnID); turn != "" {
			body["active_turn_id"] = turn
		} else {
			body["active_turn_id"] = nil
		}
	}
	return s.bridgeJSON(ctx, http.MethodPost, "/host/agent-sessions/"+url.PathEscape(s.ID)+"/heartbeat", body, nil)
}

func (s *Session) Event(ctx context.Context, clientEventID, eventType string, payload map[string]any) error {
	if strings.TrimSpace(clientEventID) == "" {
		clientEventID = newUUID()
	}
	body := map[string]any{
		"client_event_id": clientEventID,
		"type":            eventType,
		"payload":         payload,
	}
	path := "/host/agent-sessions/" + url.PathEscape(s.ID) + "/events"
	return retryAmbiguous(ctx, s.attemptTimeout(6*time.Second), func(attemptCtx context.Context) error {
		return s.bridgeJSON(attemptCtx, http.MethodPost, path, body, nil)
	})
}

func (s *Session) Claim(ctx context.Context, waitSeconds int, claimID string) (*ClaimedMessage, error) {
	if waitSeconds < 0 {
		waitSeconds = 0
	}
	if waitSeconds > 25 {
		waitSeconds = 25
	}
	var out claimResponse
	err := s.bridgeJSON(ctx, http.MethodPost, "/host/agent-sessions/"+url.PathEscape(s.ID)+"/commands/claim", map[string]any{
		"wait_seconds": waitSeconds,
		"claim_id":     claimID,
	}, &out)
	return out.Message, err
}

func (s *Session) Acknowledge(ctx context.Context, message *ClaimedMessage, outcome, upstreamID, errorText string) error {
	if message == nil {
		return errors.New("agent portal: cannot acknowledge a nil message")
	}
	body := map[string]any{
		"session_id":  s.ID,
		"lease_owner": message.LeaseOwner,
		"outcome":     outcome,
		"upstream_id": emptyToNil(upstreamID),
		"error":       emptyToNil(errorText),
	}
	path := "/host/agent-commands/" + url.PathEscape(message.MessageID) + "/ack"
	return retryAmbiguous(ctx, s.attemptTimeout(6*time.Second), func(attemptCtx context.Context) error {
		return s.bridgeJSON(attemptCtx, http.MethodPost, path, body, nil)
	})
}

func (s *Session) Finish(status, summary string) error {
	return s.FinishContext(context.Background(), status, summary)
}

// FinishContext shares a caller-owned shutdown budget across terminal retries.
func (s *Session) FinishContext(ctx context.Context, status, summary string) error {
	if s == nil {
		return nil
	}
	s.finishMu.Lock()
	defer s.finishMu.Unlock()
	s.mu.Lock()
	if s.finished {
		s.mu.Unlock()
		return nil
	}
	s.closing = true
	if s.cancelRequests != nil {
		s.cancelRequests()
	}
	s.mu.Unlock()
	body := map[string]any{"status": status, "summary": summary}
	if failure := s.watchdogExitFailure(status, summary); failure != "" {
		body["watchdog_failure"] = failure
	}
	s.mu.Lock()
	// Only a server that applies it (watchdog_observation_v1) is sent the
	// carried report; an older one would strip it unread.
	if s.finishObservation != nil && s.watchdogFeatures.observation {
		body["watchdog_observation"] = s.finishObservation
	}
	s.mu.Unlock()
	path := "/host/agent-sessions/" + url.PathEscape(s.ID) + "/finish"
	// Finish is an idempotent terminal receipt. It alone may reconcile a lost
	// communicator ACK by repeating the same status/cause, never native execution.
	err := retryAmbiguousIf(ctx, s.attemptTimeout(8*time.Second), func(attemptCtx context.Context) error {
		return s.bridgeJSON(attemptCtx, http.MethodPost, path, body, nil)
	}, func(err error) bool {
		return isRetryableAmbiguous(err) || portalErrorCode(err, "communicator_outcome_unknown")
	})
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.finished = true
	s.mu.Unlock()
	return nil
}

// carryObservation hands Finish the failure report the server has not
// acknowledged; nil leaves Finish as it was.
func (s *Session) carryObservation(observation map[string]any) {
	if s == nil || observation == nil {
		return
	}
	s.mu.Lock()
	s.finishObservation = observation
	s.mu.Unlock()
}

func (s *Session) attemptTimeout(fallback time.Duration) time.Duration {
	if s != nil && s.retryAttemptTimeout > 0 {
		return s.retryAttemptTimeout
	}
	return fallback
}

func retryAmbiguous(parent context.Context, attemptTimeout time.Duration, operation func(context.Context) error) error {
	return retryAmbiguousIf(parent, attemptTimeout, operation, isRetryableAmbiguous)
}

// retryAmbiguousIf repeats a request once, after the server's Retry-After. A
// caller waits behind it, so a longer hint ends with the refusal itself.
func retryAmbiguousIf(parent context.Context, attemptTimeout time.Duration, operation func(context.Context) error, retryable func(error) bool) error {
	attempt := func() error {
		if err := parent.Err(); err != nil {
			return err
		}
		ctx, cancel := context.WithTimeout(parent, attemptTimeout)
		defer cancel()
		return operation(ctx)
	}
	err := attempt()
	hint := retryAfter(err)
	if err == nil || !retryable(err) || hint > attemptTimeout {
		return err
	}
	if !wait(parent, backoff.New(repeatWindow, repeatWindow).Next(hint)) {
		return err
	}
	return attempt()
}

// repeatWindow spreads the one repeat of requests a server refused together.
const repeatWindow = time.Second

func retryAfter(err error) time.Duration {
	var failure *PortalError
	if errors.As(err, &failure) {
		return failure.RetryAfter
	}
	return 0
}

// parseRetryAfter reads the delta-seconds form, the only one this API sends.
func parseRetryAfter(raw string) time.Duration {
	seconds, err := strconv.Atoi(strings.TrimSpace(raw))
	if err != nil || seconds <= 0 || seconds > 3600 {
		return 0
	}
	return time.Duration(seconds) * time.Second
}

func wait(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func (s *Session) bridgeJSON(ctx context.Context, method, path string, body, out any) (err error) {
	if s == nil || s.ID == "" || (!s.localBroker && s.BridgeToken == "") {
		return errors.New("agent portal: no active bridge session")
	}
	if s.localBroker {
		return doJSON(ctx, s.http, s.BaseURL, method, path, body, "", "", out)
	}
	// A concurrent terminal response cancels every active bridge request. Keep
	// that durable verdict instead of losing it behind the sibling's cancellation.
	defer func() {
		if errors.Is(err, context.Canceled) {
			s.mu.Lock()
			if s.terminalErr != nil {
				err = s.terminalErr
			}
			s.mu.Unlock()
		}
	}()
	finishing := method == http.MethodPost && path == "/host/agent-sessions/"+url.PathEscape(s.ID)+"/finish"
	ctx, cancel, err := s.beginBridgeRequest(ctx, finishing)
	if err != nil {
		return err
	}
	defer cancel()
	s.mu.Lock()
	generation, pending := s.registrationGeneration, s.pendingRegistration
	s.mu.Unlock()
	if pending && !finishing {
		if err := s.recoverRegistration(ctx, generation, false); err != nil {
			s.rememberTerminal(err)
			return err
		}
		s.mu.Lock()
		generation = s.registrationGeneration
		s.mu.Unlock()
	}
	err = doJSON(ctx, s.http, s.BaseURL, method, path, body, "", s.BridgeToken, out)
	if !s.canRecoverBridgeError(err) || (finishing && pending) {
		s.rememberTerminal(err)
		return err
	}
	if recoverErr := s.recoverRegistration(ctx, generation, finishing); recoverErr != nil {
		s.rememberTerminal(recoverErr)
		return recoverErr
	}
	err = doJSON(ctx, s.http, s.BaseURL, method, path, body, "", s.BridgeToken, out)
	s.rememberTerminal(err)
	return err
}

func (s *Session) canRecoverBridgeError(err error) bool {
	if portalErrorCode(err, "agent_bridge_expired") || abandonedSessionError(err) {
		return true
	}
	if s == nil || !s.signedMessagingRecoveryEnabled() {
		return false
	}
	return portalErrorCode(err, "agent_messaging_binding_stale") || portalErrorCode(err, "agent_messaging_address_disabled")
}

func (s *Session) signedMessagingRecoveryEnabled() bool {
	if s == nil || !s.messagingRecovery {
		return false
	}
	if strings.TrimSpace(s.messagingConfigPath) == "" {
		// Test/embedded sessions without loader metadata keep the immutable
		// policy captured at Start. Production signed loads always set a source path.
		return true
	}
	pubkey, err := signing.PublicKey()
	if err != nil {
		return false
	}
	cfg, err := config.LoadForEngine(s.messagingConfigPath, pubkey, false, s.Engine)
	return err == nil && cfg.AgentMessaging.Enabled
}

func (s *Session) signedChannelReceiveEnabled() bool {
	if s == nil || s.Engine != config.EngineClaude || !s.channelReceiveAllowed {
		return false
	}
	if strings.TrimSpace(s.messagingConfigPath) == "" {
		// Manually constructed/test sessions have no loader metadata. Production
		// sessions re-check the current signed file below before every receive-side
		// broker operation so an administrator can revoke Channel immediately.
		return true
	}
	pubkey, err := signing.PublicKey()
	if err != nil {
		return false
	}
	cfg, err := config.LoadForEngine(s.messagingConfigPath, pubkey, false, config.EngineClaude)
	return err == nil && cfg.Engine == config.EngineClaude && cfg.AgentMessaging.Enabled && cfg.AgentMessaging.ChannelPreviewEnabled
}

func (s *Session) signedListenEnabled() bool {
	if s == nil || !s.listenAllowed {
		return false
	}
	if strings.TrimSpace(s.messagingConfigPath) == "" {
		// Same contract as signedChannelReceiveEnabled: manually constructed and
		// test sessions carry no loader metadata, while production sessions
		// re-verify the signed file below on every gated broker request, so an
		// administrator revoking listen takes effect without a restart.
		return true
	}
	pubkey, err := signing.PublicKey()
	if err != nil {
		return false
	}
	cfg, err := config.LoadForEngine(s.messagingConfigPath, pubkey, false, s.Engine)
	return err == nil && cfg.AgentMessaging.Enabled && cfg.AgentMessaging.ListenEnabled
}

// signedReceivePlaneEnabled is the gate the broker applies to a claim or a
// receive-capable bind. Either grant is sufficient: Channel keeps its
// Claude-only preview check, and listen is the engine-neutral one.
func (s *Session) signedReceivePlaneEnabled() bool {
	return s.signedListenEnabled() || s.signedChannelReceiveEnabled()
}

func (s *Session) signedReceiverEnabled() bool {
	if s == nil || !s.receiverAllowed {
		return false
	}
	if s.messagingConfigPath == "" {
		return true
	}
	key, err := signing.PublicKey()
	if err != nil {
		return false
	}
	cfg, err := config.LoadForEngine(s.messagingConfigPath, key, false, s.Engine)
	return err == nil && cfg.AgentMessaging.ReceiverEnabled && (s.Engine != config.EngineClaude || cfg.AgentMessaging.ChannelPreviewEnabled)
}

func SessionFromEnvironment(timeout time.Duration) (*Session, error) {
	socketPath := strings.TrimSpace(os.Getenv(envSocket))
	sessionID := strings.TrimSpace(os.Getenv(envSessionID))
	if socketPath == "" || sessionID == "" {
		return nil, errors.New("agent portal is unavailable in this process; run #afk inside a cdx/clx managed session")
	}
	client := newUnixHTTPClient(socketPath, timeout)
	return &Session{
		ID:          sessionID,
		BaseURL:     "http://agent-portal.local",
		Engine:      strings.TrimSpace(os.Getenv(envEngine)),
		http:        client,
		localBroker: true,
	}, nil
}

func doJSON(ctx context.Context, client *http.Client, baseURL, method, path string, body any, hostAPIKey, bridgeToken string, out any) error {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return err
		}
		reader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(ctx, method, baseURL+path, reader)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "cxx-agent-portal/1")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if hostAPIKey != "" {
		req.Header.Set("X-API-Key", hostAPIKey)
		communicator.SetAPIHeader(req.Header)
	}
	if bridgeToken != "" {
		req.Header.Set("X-Agent-Bridge-Token", bridgeToken)
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("agent portal %s %s: %w", method, path, err)
	}
	defer resp.Body.Close()
	limit := int64(1 << 20)
	if strings.HasSuffix(path, "/attachments/get") {
		limit = 6 << 20
	}
	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if int64(len(raw)) > limit {
		return errors.New("agent portal response too large")
	}
	if readErr != nil {
		return readErr
	}
	if resp.StatusCode >= 400 {
		var failure struct {
			Message string `json:"message"`
			Code    string `json:"code"`
			Error   *struct {
				Message string `json:"message"`
				Code    string `json:"code"`
			} `json:"error"`
		}
		_ = json.Unmarshal(raw, &failure)
		if failure.Error != nil {
			if failure.Code == "" {
				failure.Code = failure.Error.Code
			}
			if failure.Message == "" {
				failure.Message = failure.Error.Message
			}
		}
		if failure.Message == "" {
			failure.Message = http.StatusText(resp.StatusCode)
		}
		return &PortalError{Status: resp.StatusCode, Code: failure.Code, Message: failure.Message, Path: path, Extra: portalErrorExtra(raw), RetryAfter: parseRetryAfter(resp.Header.Get("Retry-After"))}
	}
	if out == nil || len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	var probe struct {
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(raw, &probe); err != nil {
		return fmt.Errorf("agent portal %s: decode response: %w", path, err)
	}
	payload := raw
	if len(probe.Data) > 0 && string(probe.Data) != "null" {
		payload = probe.Data
	}
	if err := json.Unmarshal(payload, out); err != nil {
		return fmt.Errorf("agent portal %s: decode payload: %w", path, err)
	}
	return nil
}

func (s *Session) recoverRegistration(ctx context.Context, observedGeneration uint64, finishing bool) (err error) {
	if s == nil || s.localBroker || s.hostAPIKey == "" {
		return errors.New("agent portal: bridge recovery is unavailable")
	}
	release, err := s.acquireRecovery(ctx)
	if err != nil {
		return err
	}
	defer release()
	// Record a permanent renewal verdict before releasing the single-flight gate:
	// queued callers must not race another registration after a terminal result.
	defer func() { s.rememberTerminal(err) }()
	s.mu.Lock()
	if len(s.registrationBody) == 0 {
		s.mu.Unlock()
		return errors.New("agent portal: bridge recovery is unavailable")
	}
	if s.terminalErr != nil {
		err := s.terminalErr
		s.mu.Unlock()
		return err
	}
	if s.finished || (s.closing && !finishing) {
		s.mu.Unlock()
		return sessionFinishedError()
	}
	if s.registrationGeneration != observedGeneration {
		s.mu.Unlock()
		return nil
	}
	registrationBody := make(map[string]any, len(s.registrationBody))
	for key, value := range s.registrationBody {
		registrationBody[key] = value
	}
	s.mu.Unlock()
	var response registerResponse
	if err := doJSON(ctx, s.http, s.BaseURL, http.MethodPost, "/host/agent-sessions", registrationBody, s.hostAPIKey, "", &response); err != nil {
		return err
	}
	if !response.Enabled {
		return &PortalError{Status: http.StatusServiceUnavailable, Code: "agent_portal_disabled", Message: "Agent portal is disabled"}
	}
	if response.SessionID != s.ID || response.BridgeToken != s.BridgeToken {
		return &PortalError{Status: http.StatusConflict, Code: "agent_session_conflict", Message: "Bridge recovery returned a different session credential"}
	}
	s.mu.Lock()
	if s.finished || (s.closing && !finishing) {
		s.mu.Unlock()
		return sessionFinishedError()
	}
	if s.registrationGeneration != observedGeneration {
		s.mu.Unlock()
		return nil
	}
	if response.AgentAddress != nil && response.AgentAddress.Address != "" {
		registrationBody["agent_address"] = response.AgentAddress.Address
		registrationBody["binding_generation"] = response.AgentAddress.BindingGeneration
		// Same launch credential, so the server's name is authoritative: a late
		// native bind or a reassigned name after a long outage renamed it.
		if s.LaunchName != "" && s.LaunchName != response.AgentAddress.Name {
			s.renamedFrom = s.LaunchName
			fmt.Fprintf(os.Stderr, "agent portal: this agent is now %s (was %s, %s)\n", response.AgentAddress.Name, s.LaunchName, response.AgentAddress.Address)
		}
		s.LaunchName = response.AgentAddress.Name
	}
	s.registrationBody = registrationBody
	s.registrationGeneration++
	s.watchdogFeatures = s.watchdogFeatures.merge(watchdogFeatures{observation: response.Capabilities.WatchdogObservationV1})
	s.pendingRegistration = false
	s.registrationStatus = 0
	s.mu.Unlock()
	return nil
}

func portalErrorCode(err error, code string) bool {
	var portalErr *PortalError
	return errors.As(err, &portalErr) && portalErr.Code == code
}

func isRetryableAmbiguous(err error) bool {
	if err == nil || isTerminalBridgeError(err) {
		return false
	}
	var portalErr *PortalError
	if !errors.As(err, &portalErr) {
		return true
	}
	return portalErr.Code == "broker_upstream_unavailable" ||
		portalErr.Status == http.StatusRequestTimeout ||
		portalErr.Status == http.StatusTooManyRequests ||
		portalErr.Status == http.StatusInternalServerError ||
		portalErr.Status == http.StatusBadGateway ||
		portalErr.Status == http.StatusServiceUnavailable ||
		portalErr.Status == http.StatusGatewayTimeout
}

func newHTTPClient(caBundlePath *string, allowInsecure bool, timeout time.Duration) (*http.Client, error) {
	// #nosec G402 -- this is an explicit signed per-host fleet setting and
	// mirrors the existing orchestrator clients.
	tlsConfig := &tls.Config{InsecureSkipVerify: allowInsecure}
	if caBundlePath != nil && strings.TrimSpace(*caBundlePath) != "" {
		raw, err := os.ReadFile(strings.TrimSpace(*caBundlePath))
		if err != nil {
			return nil, fmt.Errorf("agent portal: read CA bundle: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(raw) {
			return nil, errors.New("agent portal: CA bundle contained no certificates")
		}
		tlsConfig.RootCAs = pool
	}
	responseHeaderTimeout := 35 * time.Second
	if timeout > responseHeaderTimeout {
		responseHeaderTimeout = timeout
	}
	transport := &http.Transport{
		DialContext:           ipv4.PreferDialContext(),
		TLSClientConfig:       tlsConfig,
		MaxIdleConns:          4,
		IdleConnTimeout:       45 * time.Second,
		TLSHandshakeTimeout:   8 * time.Second,
		ResponseHeaderTimeout: responseHeaderTimeout,
	}
	// Every call already has a bounded context. A client-wide eight-second
	// timeout would abort the documented 20-25 second command long poll.
	return &http.Client{Transport: communicator.Wrap(transport), CheckRedirect: httpguard.Redirect}, nil
}

func currentUsername() string {
	if current, err := user.Current(); err == nil && strings.TrimSpace(current.Username) != "" {
		return current.Username
	}
	for _, key := range []string{"USER", "LOGNAME"} {
		if value := strings.TrimSpace(os.Getenv(key)); value != "" {
			return value
		}
	}
	return "unknown"
}

func emptyToNil(value string) any {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	return strings.TrimSpace(value)
}

func newUUID() string {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		// rand.Read only fails on a broken kernel entropy source. Keep this
		// visibly non-secret ID unique enough without exposing any credential.
		now := time.Now().UnixNano()
		for i := range raw {
			raw[i] = byte(now >> (i % 8 * 8))
		}
	}
	raw[6] = (raw[6] & 0x0f) | 0x40
	raw[8] = (raw[8] & 0x3f) | 0x80
	hexID := hex.EncodeToString(raw)
	return hexID[0:8] + "-" + hexID[8:12] + "-" + hexID[12:16] + "-" + hexID[16:20] + "-" + hexID[20:32]
}

func newBridgeToken() (string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("agent portal: generate bridge credential: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(raw), nil
}

func safeID(value string) bool {
	if len(value) < 8 || len(value) > 80 {
		return false
	}
	for _, r := range value {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-') {
			return false
		}
	}
	return true
}

func isCanonicalUUID(value string) bool {
	if len(value) != 36 || value[8] != '-' || value[13] != '-' || value[18] != '-' || value[23] != '-' {
		return false
	}
	for index, r := range value {
		if index == 8 || index == 13 || index == 18 || index == 23 {
			continue
		}
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')) {
			return false
		}
	}
	return true
}
