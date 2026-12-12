package communicator

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/user"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/residency"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

type sharedCall struct {
	done     chan struct{}
	response frame
	unknown  bool
	err      error
}
type server struct {
	releaseWake      chan struct{}
	localChanged     chan struct{}
	validatedCache   validatedRAM
	jobRefs          map[string]int
	scopes           map[string]*scopeState
	syncCalls        map[string]*syncCall
	active           int
	fallback         bool
	cfg              *config.Config
	version          string
	mu               sync.Mutex
	conn             *connection
	leases           int
	leaseClasses     map[leaseClass]int
	lastUsed         time.Time
	requests, shared uint64
	lastError        string
	// mcp is what forwarded /mcp frames experienced; see mcp_health.go.
	mcp mcpHealth
	// refusal is the server's host-credential verdict (401 / 403 host_*) on the last
	// refused handshake; nil once a connection succeeds or fails for another reason.
	refusal      *handshakeRefusal
	lastSync     string
	calls        map[string]*sharedCall
	residentWake chan struct{}
	dirty        chan struct{}
	authDirty    chan struct{}
	jobs         map[string]syncJob
	// failures counts consecutive failed connection attempts; zero means the
	// control connection is either up or still being established for the first time.
	failures int
	// attempting/attempts/lastAttemptEnd let a waiting request tell an attempt in
	// flight from an idle backoff, and kick wakes the backoff for an on-demand redial.
	attempting     bool
	attempts       uint64
	attemptStarted time.Time
	lastAttemptEnd time.Time
	redialAt       time.Time // when connectLoop dials again by itself
	kick           chan struct{}
	policyBusy     atomic.Bool

	// downSince is when the current outage began (zero while connected or before
	// the first failure); lastCause/lastHandshakeStatus classify the newest
	// failure for the 503 "connection" field (see unavailable_cause.go).
	downSince           time.Time
	lastCause           string
	lastHandshakeStatus int

	// invalidatedAt is when the newest server invalidation arrived (a pushed
	// frame or a reconnect). A content exchange that started earlier cannot
	// satisfy a scheduled pass; everConnected tells a first connection, which has
	// missed nothing, from a reconnect.
	invalidatedAt time.Time
	everConnected bool
	// primed records, per engine and native home, when the newest complete
	// content pass this owner ran for it STARTED. A scope is primed only while
	// that pass started after invalidatedAt (see primedLocked): an invalidation,
	// including the reconnect after a server deploy, reaches only scopes with a
	// live lease, so a scope without one must fall back to a full exchange.
	primed map[string]time.Time
	// updateTrigger wakes the injected updater; updateStatus is its report.
	updateTrigger chan struct{}
	updateStatus  *UpdateStatus
	// apiLevels is the newest server declaration of api_version/min_api (see
	// apiversion.go); apiBackoff is the updater's below-minimum backoff.
	// apiHello says the server declared a level, so it parses api_version in
	// hello; it is cleared again by a handshake that is refused.
	apiLevels  APILevels
	apiBackoff APIBackoff
	apiHello   atomic.Bool
	// stop ends the owner (set by serve); terminating makes a remote terminate
	// request single-shot.
	stop        context.CancelFunc
	terminating atomic.Bool
	// draining is set once a remote stop is accepted: no new application work is admitted.
	draining           atomic.Bool
	runtimeID          string
	resident           atomic.Bool
	residentReportBusy atomic.Bool
	residentState      *residentState
	// image is the executable an on-demand owner started from; exeReplaced is
	// set once the installed path names another file (see retireIfReplaced).
	image            *executableImage
	exeReplaced      atomic.Bool
	replacedProbedAt time.Time
	// replacedAt is when this owner first saw the replacement; retireBlockedBy
	// names the engines whose native sessions made the newest quiet probe fail.
	replacedAt      time.Time
	retireBlockedBy []string
	// handoverSuppressed says why this replaced owner keeps the fully quiet
	// gate instead of handing over under live sessions (see liveHandoverAllowed).
	handoverSuppressed string
	// supervisors tracks supervise's goroutines, so a caller can tell that no
	// retirement decision is still running after the owner stopped.
	supervisors sync.WaitGroup
}

func (s *server) configSnapshot() *config.Config {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg
}

func serve(ctx context.Context, path, version string) error {
	return serveWithResident(ctx, path, version, nil)
}

func serveWithResident(ctx context.Context, path, version string, options *ResidentOptions) error {
	key, err := signing.PublicKey()
	if err != nil {
		return err
	}
	cfg, err := loadSigned(path, key)
	if err != nil {
		return err
	}
	if cfg.Orchestrator.CommunicatorProtocol != Protocol && cfg.Orchestrator.CommunicatorRuntimeProtocol != residency.Protocol {
		return fmt.Errorf("communicator not enabled in signed config")
	}
	socket, err := socketPath(cfg.Orchestrator.BaseURL)
	if err != nil {
		return err
	}
	if cfg.Orchestrator.CommunicatorRuntimeProtocol == residency.Protocol {
		release, err := claimResidentNamespace(cfg.Orchestrator.BaseURL, socket)
		if err != nil {
			return fmt.Errorf("resident owner election: %w", err)
		}
		defer release()
	}
	lock, err := ipc.TryAcquireExclusivePath(filepath.Join(filepath.Dir(socket), "owner.lock"))
	if err == ipc.ErrHeld {
		return nil
	}
	if err != nil {
		return err
	}
	defer lock.Release()
	// Only the exclusive owner may remove a socket left by a crashed predecessor.
	if err := os.Remove(socket); err != nil && !os.IsNotExist(err) {
		return err
	}
	listener, err := net.Listen("unix", socket)
	if err != nil {
		return err
	}
	defer listener.Close()
	defer os.Remove(socket)
	if err := os.Chmod(socket, 0600); err != nil {
		return err
	}
	if options != nil {
		if err := options.adoption.acquired(); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	s := &server{residentWake: make(chan struct{}, 1), releaseWake: make(chan struct{}, 1), stop: cancel, runtimeID: runtimeIdentity(socket), kick: make(chan struct{}, 1), cfg: cfg, version: version, lastUsed: time.Now(), calls: map[string]*sharedCall{}, dirty: make(chan struct{}, 1), authDirty: make(chan struct{}, 1), jobs: map[string]syncJob{}, jobRefs: map[string]int{}}
	httpServer := &http.Server{Handler: s, ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
	if cfg.Orchestrator.CommunicatorRuntimeProtocol == residency.Protocol {
		s.residentState = &residentState{socket: socket}
		httpServer.Handler = residentHandler{s}
	}
	if options == nil {
		s.image = currentExecutable()
	}
	if options != nil {
		if cfg.Orchestrator.CommunicatorRuntimeProtocol != residency.Protocol {
			return fmt.Errorf("resident runtime not enabled in signed config")
		}
		s.residentState = &residentState{options: *options, socket: socket, managed: true}
		s.resident.Store(true)
		httpServer.Handler = residentHandler{s}
		s.residentState.work.Add(1)
		go func() { defer s.residentState.work.Done(); s.residentLoop(ctx) }()
		defer func() { cancel(); s.residentState.work.Wait() }()
	}
	defer httpServer.Close()
	go s.connectLoop(ctx)
	go s.syncLoop(ctx)
	go s.providerReleaseLoop(ctx)
	s.startUpdater(ctx, path)
	s.supervise(ctx, cancel, httpServer, 5*time.Second, 5*time.Minute)
	err = httpServer.Serve(listener)
	if err == http.ErrServerClosed {
		return nil
	}
	return err
}

// supervise ends the process when it is told to stop or has been idle for idleAfter.
// Both paths must close the HTTP server: that is what ends serve(). Cancelling the
// context alone stops the connection and sync loops but leaves the socket
// accepting, so a zombie owner would hold the lock and answer 503 to every client.
func (s *server) supervise(ctx context.Context, cancel context.CancelFunc, httpServer *http.Server, interval, idleAfter time.Duration) {
	s.supervisors.Add(2)
	go func() {
		defer s.supervisors.Done()
		<-ctx.Done()
		httpServer.Close()
	}()
	go func() {
		defer s.supervisors.Done()
		timer := time.NewTicker(interval)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
				s.mu.Lock()
				idle := !s.resident.Load() && s.leases == 0 && s.active == 0 && len(s.calls) == 0 && time.Since(s.lastUsed) >= idleAfter
				if s.residentState != nil {
					for _, scope := range s.scopes {
						if scope.running {
							idle = false
						}
					}
					idle = idle && len(s.syncCalls) == 0
				}
				s.mu.Unlock()
				if idle {
					cancel()
					return
				}
				if s.retireIfReplaced(cancel) {
					return
				}
			}
		}
	}()
}

func (s *server) invalidate() { s.invalidateContent(nil) }
func (s *server) invalidateContent(scopes []string) {
	defer s.notifyLocal()
	s.validatedCache.invalidateLocal(scopes...)
	content := len(scopes) == 0
	for _, scope := range scopes {
		if scope != "knowledge" && scope != "projects" {
			content = true
		}
	}
	if !content {
		return
	}
	if len(scopes) == 0 {
		s.signalResidentPolicy()
	} else {
		for _, scope := range scopes {
			if scope == "policy" || scope == "config" {
				s.signalResidentPolicy()
				break
			}
		}
	}
	s.mu.Lock()
	s.invalidatedAt = time.Now()
	s.mu.Unlock()
	s.signalDirty()
}

// signalDirty asks the scheduler for a forced pass without recording that the
// server's state changed.
func (s *server) signalDirty() {
	select {
	case s.dirty <- struct{}{}:
	default:
	}
}

// noteFailureLocked records why the last attempt ended. A host-credential verdict
// from the server is kept only until the next attempt ends, so a stale one is never
// replayed to a request after the cause is gone. s.mu must be held.
func (s *server) noteFailureLocked(err error) {
	if err != nil {
		s.lastError = err.Error()
	}
	s.lastCause, s.lastHandshakeStatus = outageCause(err)
	s.refusal = nil
	var refused *handshakeRefusal
	if errors.As(err, &refused) && refused.hostVerdict() {
		s.refusal = refused
	}
}

// beginAttempt marks a connection attempt in flight and consumes any stale kick.
func (s *server) beginAttempt() {
	s.mu.Lock()
	s.attempting = true
	s.attempts++
	s.attemptStarted = time.Now()
	s.mu.Unlock()
	select {
	case <-s.kick:
	default:
	}
}

// requestReconnect cuts the reconnect backoff short on behalf of a waiting request.
func (s *server) requestReconnect() {
	select {
	case s.kick <- struct{}{}:
	default:
	}
}

func (s *server) connectLoop(ctx context.Context) {
	retry := backoff.New(redialWait, 30*time.Second)
	for ctx.Err() == nil {
		s.beginAttempt()
		// Reload the signed file on reconnect so a credential rotation is observed.
		key, _ := signing.PublicKey()
		cfg, err := s.reloadConfig(key)
		if err == nil {
			s.mu.Lock()
			s.cfg = cfg
			s.mu.Unlock()
		}
		if err == nil && cfg.Orchestrator.CommunicatorProtocol != Protocol {
			s.mu.Lock()
			s.fallback = true
			s.mu.Unlock()
			err = fmt.Errorf("communicator disabled in signed config")
		}
		var c *connection
		if err == nil {
			transport, e := directTransport(cfg)
			err = e
			if err == nil {
				dialCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
				ws, e := dial(dialCtx, cfg, transport)
				cancel()
				err = e
				if err == nil {
					c = &connection{ws: ws, pending: map[string]chan frame{}, done: make(chan struct{}), ready: make(chan struct{}), invalidated: s.invalidate, cacheInvalidated: s.invalidateContent, updateAvailable: s.triggerUpdate, authChanged: s.invalidateAuth, accountSwitch: s.signalAccountSwitch, onTerminate: s.terminate, runtimeID: s.runtimeID, preTerminate: s.preflightStop, residentReport: s.sampleResidentReport, residentChanged: s.signalResidentPolicy, apiObserved: s.observeAPI}
					go c.receive()
					hello := map[string]any{"type": "hello", "protocol": Protocol, "username": communicatorUsername(), "version": s.version}
					// Older servers parse hello strictly and refuse unknown keys,
					// so api_version is added only once this server declared a
					// level itself; the X-Cxx-Api upgrade header always carries it.
					apiHello := s.apiHello.Load()
					if apiHello {
						hello["api_version"] = APIVersion
					}
					err = c.send(hello)
					if err == nil {
						select {
						case <-c.ready:
						case <-c.done:
							if apiHello {
								// A rolled-back server: retry with the legacy hello.
								s.apiHello.Store(false)
							}
							err = fmt.Errorf("communicator handshake rejected")
						case <-ctx.Done():
							err = ctx.Err()
						case <-time.After(15 * time.Second):
							err = fmt.Errorf("communicator handshake timeout")
						}
					}
				}
			}
		}
		if err == nil {
			s.mu.Lock()
			s.conn = c
			s.noteConnectedLocked(time.Now())
			firstConnect := !s.everConnected
			s.everConnected = true
			s.mu.Unlock()
			retry.Connected()
			s.signalResidentPolicy()
			if firstConnect {
				// Nothing was missed by an owner that never had a connection, and a
				// launch's bootstrap that started while this connection was still
				// being made reads server state only after it: it stays fresh.
				s.signalDirty()
			} else {
				s.invalidate()
			}
			timer := time.NewTicker(15 * time.Second)
			lastMetadata := ""
		live:
			for {
				select {
				case <-c.done:
					break live
				case <-ctx.Done():
					break live
				case <-timer.C:
					c.pingLocalStates(time.Now())
					s.mu.Lock()
					leases, last := s.leases, s.lastSync
					counts := s.sessionCountsLocked()
					syncScopes := s.scopeViewsLocked()
					s.mu.Unlock()
					var synced any
					if last != "" {
						synced = last
					}
					metadata := map[string]any{"type": "heartbeat", "sessions": leases, "transport_leases": counts.TransportLeases, "managed_sessions": counts.ManagedSessions, "anonymous_transport_leases": counts.AnonymousTransportLeases, "synced_at": synced, "sync_scopes": syncScopes}
					c.mu.Lock()
					stateEnabled := c.stateEnabled
					c.mu.Unlock()
					encoded, _ := json.Marshal(metadata)
					if !stateEnabled || string(encoded) != lastMetadata {
						if c.send(metadata) != nil {
							break live
						}
						lastMetadata = string(encoded)
					} else {
						if c.send(map[string]any{"type": "ping"}) != nil {
							break live
						}
					}
					c.queueResidentReport()
				}
			}
			timer.Stop()
			err = fmt.Errorf("control connection disconnected")
		}
		if c != nil {
			c.ws.Close()
		}
		var refused *handshakeRefusal
		var hint time.Duration
		if errors.As(err, &refused) {
			hint = refused.RetryAfter
		}
		delay := retry.Next(hint)
		s.mu.Lock()
		s.noteAttemptFailedLocked(err, time.Now())
		s.redialAt = time.Now().Add(delay)
		s.mu.Unlock()
		// The policy read may block on a dead network for its whole timeout; it must
		// not hold back the next (possibly requested) connection attempt.
		if s.policyBusy.CompareAndSwap(false, true) {
			go func() {
				defer s.policyBusy.Store(false)
				s.refreshPolicy(ctx)
			}()
		}
		select {
		case <-ctx.Done():
			return
		case <-s.kick:
		case <-time.After(delay):
		}
	}
}

func (s *server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// A stopping owner admits nothing new (status excepted, and the leases and
	// streams already open run down with the process). This is a definitive
	// "not sent": callers retry against the owner that replaces this one.
	if s.draining.Load() && r.URL.Path != "/_comm/status" && r.URL.Path != "/_comm/handoff" {
		writeUnavailableOutage(w, false, stoppingCause, &connectionOutage{Cause: outageOwnerStopping})
		return
	}
	s.mu.Lock()
	if r.URL.Path != "/_comm/status" && r.Context().Value(residentRequestKey{}) != true {
		s.lastUsed = time.Now()
	}
	s.mu.Unlock()
	switch r.URL.Path {
	case "/_comm/handoff":
		s.handoff(w, r)
		return
	case "/_comm/provider-release":
		s.providerReleaseHTTP(w, r)
		return
	case "/_comm/state":
		s.state(w, r)
		return
	case "/_comm/daemon":
		s.daemon(w, r)
		return
	case "/_comm/sync":
		s.syncHTTP(w, r)
		return
	case "/_comm/status":
		residentView := s.residentView()
		s.mu.Lock()
		counts := s.sessionCountsLocked()
		matrix := s.connectionMatrixLocked()
		status := map[string]any{"connection_matrix": matrix, "transport_leases": counts.TransportLeases, "managed_sessions": counts.ManagedSessions, "anonymous_transport_leases": counts.AnonymousTransportLeases, "protocol": Protocol, "version": s.version, "pid": os.Getpid(), "connected": s.conn != nil, "https_fallback": s.fallback, "sessions": s.leases, "requests": s.requests, "coalesced": s.shared, "last_error": s.lastError, "synced_at": s.lastSync, "sync_protocol": SyncProtocol, "sync_scopes": s.scopeViewsLocked(), "local_errors": s.localErrorsLocked(), "mcp": s.mcp.view()}
		if s.conn != nil {
			s.conn.mu.Lock()
			if s.conn.stateEnabled {
				status["control_state_protocol"] = 1
			}
			s.conn.mu.Unlock()
		}
		if s.updateStatus != nil {
			status["update"] = *s.updateStatus
		}
		status["api"] = apiView(s.apiLevels, s.apiBackoff)
		if outage := s.outageLocked(); outage != nil {
			if outage.Since != "" {
				status["disconnected_since"] = outage.Since
			}
			if outage.LastAttempt != "" {
				status["last_attempt_at"] = outage.LastAttempt
			}
			if outage.FailedAttempts > 0 {
				status["failed_attempts"] = outage.FailedAttempts
			}
		}
		status["started_at"] = processStarted.Format(time.RFC3339)
		s.replacedStatusLocked(status)
		s.mu.Unlock()
		status["cache"] = s.validatedCache.status()
		for key, value := range residentView {
			status[key] = value
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(status)
		return
	case "/_comm/lease":
		ids, fresh, err := s.registerJobs(r)
		if err != nil {
			http.Error(w, "invalid client scopes", 400)
			return
		}
		defer func() {
			s.mu.Lock()
			defer s.mu.Unlock()
			for _, id := range ids {
				s.jobRefs[id]--
				if s.jobRefs[id] <= 0 {
					delete(s.jobRefs, id)
					delete(s.jobs, id)
				}
			}
		}()
		s.mu.Lock()
		s.leases++
		class := s.classifyLeaseLocked(ids)
		if s.leaseClasses == nil {
			s.leaseClasses = map[leaseClass]int{}
		}
		s.leaseClasses[class]++
		s.mu.Unlock()
		defer func() {
			s.mu.Lock()
			s.leases--
			s.leaseClasses[class]--
			if s.leaseClasses[class] == 0 {
				delete(s.leaseClasses, class)
			}
			s.lastUsed = time.Now()
			s.mu.Unlock()
		}()
		w.WriteHeader(200)
		w.(http.Flusher).Flush()
		if fresh {
			s.wake()
		}
		lastStates := map[string]string{}
		initial := make(chan struct{})
		close(initial)
		var changed <-chan struct{} = initial
		for {
			select {
			case <-r.Context().Done():
				return
			case <-changed:
				changed = s.localChanges()
				s.mu.Lock()
				attached := []syncJob{}
				for _, id := range ids {
					if job, ok := s.jobs[id]; ok && job.Owner && job.Auth {
						attached = append(attached, job)
					}
				}
				s.mu.Unlock()
				for _, job := range attached {
					if signedSyncDisabled(job) {
						s.mu.Lock()
						state := s.stateLocked(job)
						s.mu.Unlock()
						select {
						case state.gate <- struct{}{}:
							<-state.gate
						case <-r.Context().Done():
							return
						}
						_ = json.NewEncoder(w).Encode(AuthStatus{Type: "auth_handoff"})
						w.(http.Flusher).Flush()
						return
					}
				}
				s.mu.Lock()
				states := []AuthStatus{}
				for _, id := range ids {
					if job, ok := s.jobs[id]; ok && job.Auth {
						states = append(states, s.stateLocked(job).auth)
					}
				}
				s.mu.Unlock()
				for _, status := range states {
					raw, _ := json.Marshal(status)
					if lastStates[status.Scope] == string(raw) {
						continue
					}
					lastStates[status.Scope] = string(raw)
					if json.NewEncoder(w).Encode(status) != nil {
						return
					}
				}
				if _, err := io.WriteString(w, "\n"); err != nil {
					return
				}
				w.(http.Flusher).Flush()
			}
		}
	}
	if strings.HasPrefix(r.URL.Path, "/_comm/") {
		http.NotFound(w, r)
		return
	}
	if !managedRequestAllowed(r) {
		http.Error(w, routeForbidden, http.StatusForbidden)
		return
	}
	// Binary transfer requests never enter the bounded control-frame buffer.
	binary := requestPath(r) == "/host/transfers" || strings.HasPrefix(requestPath(r), "/host/transfers/")
	var body []byte
	var err error
	if !binary {
		body, err = bufferedBody(r, 8*1024*1024)
		if err != nil {
			http.Error(w, err.Error(), http.StatusRequestEntityTooLarge)
			return
		}
	}
	s.mu.Lock()
	s.requests++
	s.active++
	defer func() {
		s.mu.Lock()
		s.active--
		if r.Context().Value(residentRequestKey{}) != true {
			s.lastUsed = time.Now()
		}
		s.mu.Unlock()
	}()
	fallback := s.fallback
	connected := s.conn != nil
	s.mu.Unlock()
	if binary {
		s.forwardTransfer(w, r, r.Body, r.ContentLength)
		return
	}
	requestFrame := frame{Method: r.Method, Path: r.URL.RequestURI(), Headers: headers(r.Header), Body: body}
	if (r.Header.Get("X-Cxx-Cache-Protocol") == "2" || r.Header.Get("X-Cxx-Cache-Protocol") == "3") && cacheCandidate(requestFrame) {
		protocol := ValidatedCacheProtocol
		if r.Header.Get("X-Cxx-Cache-Protocol") == "3" && localContentCandidate(requestFrame) {
			protocol = LocalContentCacheProtocol
		}
		online := func() bool {
			s.mu.Lock()
			defer s.mu.Unlock()
			if s.conn == nil {
				return false
			}
			select {
			case <-s.conn.done:
				return false
			default:
				return !s.fallback
			}
		}
		result, unknown, cacheErr := s.validatedCache.readMode(r.Context(), requestFrame, s.cacheExchange, protocol, online)
		if cacheErr != nil {
			// Never turn an unconfirmed read into an offline-credential launch.
			// A bootstrap/session admission may already have committed.
			if cause := operatorerror.ConnectionCause(cacheErr); cause != "" {
				writeUnavailableDetails(w, unknown, "", cause)
			} else {
				s.writeUnavailable(w, unknown)
			}
			return
		}
		for key, value := range result.Headers {
			w.Header().Set(key, value)
		}
		if !result.cacheDeadline.IsZero() && !cacheBefore(result.cacheDeadline) {
			s.writeUnavailable(w, false)
			return
		}
		w.WriteHeader(result.Status)
		_, _ = w.Write(result.Body)
		return
	}
	if fallback || r.URL.Path == "/wrapper/v2/config" && !connected {
		s.download(w, r, body)
		return
	}
	// Downloads/large attachments remain inside this process but use independent
	// HTTP streams, keeping interactive control frames bounded. They never need
	// the control connection, so they must not wait for it to reconnect. The
	// path is the one the router dispatches, so a trailing slash still selects
	// the stream.
	routed := requestPath(r)
	if len(body) > maxFrameBody || wrapperArtifactPath(routed) || strings.Contains(routed, "/download") || strings.Contains(routed, "/attachments/") || strings.HasSuffix(routed, "/stream") {
		s.download(w, r, body)
		return
	}
	c := s.waitConnection(r.Context())
	if c == nil {
		s.writeControlUnavailable(w)
		return
	}
	f := frame{Method: r.Method, Path: r.URL.RequestURI(), Headers: headers(r.Header), Body: body}
	var result frame
	var unknown bool
	if coalescible(f) {
		result, unknown, err = s.coalesce(r.Context(), c, f)
	} else {
		result, unknown, err = c.request(r.Context(), f)
	}
	if err != nil {
		s.writeUnavailable(w, unknown)
		return
	}
	if routed == "/mcp" {
		s.noteMCPResult(result.Status, result.Body)
	}
	// The handler already finished. Retrying a write would repeat it. Idempotent
	// reads can move to the unbounded HTTPS transfer and still return one body.
	if result.Status == http.StatusBadGateway && oversizedResponse(result.Body) {
		if retryOversizedRead(r, body) {
			s.download(w, r, body)
		} else {
			// The operation completed but its result could not be delivered.
			// A 502 would invite the existing clients to retry the mutation.
			writeUnavailable(w, true)
		}
		return
	}
	for k, v := range result.Headers {
		w.Header().Set(k, v)
	}
	if result.Status < 100 {
		s.writeUnavailable(w, true)
		return
	}
	w.WriteHeader(result.Status)
	w.Write(result.Body)
}

func oversizedResponse(body []byte) bool {
	var payload struct {
		Code string `json:"code"`
	}
	return json.Unmarshal(body, &payload) == nil && payload.Code == "communicator_response_too_large"
}

func retryOversizedRead(r *http.Request, body []byte) bool {
	switch r.Method {
	case http.MethodGet, http.MethodHead:
		return true
	case http.MethodPost:
		// Bootstrap can exchange auth or admit a session. Reuse the existing
		// byte-identical content-read contract instead of trusting its name.
		return coalescible(frame{Method: r.Method, Path: requestPath(r), Body: body})
	}
	return false
}

// Only concurrent identical reads are shared, never cached authorization or
// mutable MCP replies. The complete body/credential/engine is part of the key.
func coalescible(f frame) bool {
	if f.Method == "GET" {
		return f.Path == "/versions"
	}
	if f.Method != "POST" {
		return false
	}
	if f.Path == "/agents/retrieve" || f.Path == "/config/retrieve" {
		return true
	}
	if f.Path == "/sync/bootstrap" {
		var b map[string]json.RawMessage
		if json.Unmarshal(f.Body, &b) != nil {
			return false
		}
		return string(b["include_auth"]) == "false" && len(b["auth_candidate"]) == 0 && len(b["session_id"]) == 0
	}
	return false
}
func (s *server) coalesce(ctx context.Context, c *connection, f frame) (frame, bool, error) {
	raw, _ := json.Marshal(f)
	sum := sha256.Sum256(raw)
	key := hex.EncodeToString(sum[:])
	s.mu.Lock()
	if call := s.calls[key]; call != nil {
		s.shared++
		s.mu.Unlock()
		select {
		case <-call.done:
			return call.response, call.unknown, call.err
		case <-ctx.Done():
			return frame{}, false, ctx.Err()
		}
	}
	call := &sharedCall{done: make(chan struct{})}
	s.calls[key] = call
	s.mu.Unlock()
	// A cancelled waiter must not cancel another client's identical read.
	go func() {
		work, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		call.response, call.unknown, call.err = c.request(work, f)
		s.mu.Lock()
		delete(s.calls, key)
		close(call.done)
		s.mu.Unlock()
	}()
	select {
	case <-call.done:
		return call.response, call.unknown, call.err
	case <-ctx.Done():
		return frame{}, false, ctx.Err()
	}
}
func (s *server) download(w http.ResponseWriter, r *http.Request, body []byte) {
	s.forwardTransfer(w, r, responseBody(body), int64(len(body)))
}

func (s *server) forwardTransfer(w http.ResponseWriter, r *http.Request, body io.Reader, length int64) {
	if !managedRequestAllowed(r) {
		http.Error(w, routeForbidden, http.StatusForbidden)
		return
	}
	cfg := s.configSnapshot()
	transport, err := directTransport(cfg)
	if err != nil {
		s.writeUnavailable(w, false)
		return
	}
	defer transport.CloseIdleConnections()
	req, err := http.NewRequestWithContext(r.Context(), r.Method, strings.TrimRight(cfg.Orchestrator.BaseURL, "/")+r.URL.RequestURI(), body)
	if err != nil {
		s.writeUnavailable(w, false)
		return
	}
	req.Header = transferHeaders(r, cfg.Orchestrator.APIKey)
	req.ContentLength = length
	res, err := (&http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}).Do(req)
	if err != nil {
		s.writeUnavailable(w, r.Method != "GET" && r.Method != "HEAD")
		return
	}
	defer res.Body.Close()
	for k, v := range res.Header {
		w.Header()[k] = v
	}
	w.WriteHeader(res.StatusCode)
	if strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		w.(http.Flusher).Flush()
		io.Copy(flushWriter{w}, res.Body)
	} else {
		io.Copy(w, res.Body)
	}
}

func communicatorUsername() string {
	if u, err := user.Current(); err == nil {
		return u.Username
	}
	if name := os.Getenv("USER"); name != "" {
		return name
	}
	return fmt.Sprint(os.Getuid())
}

// Keep watchdog heartbeats visible immediately through the local HTTP bridge.
type flushWriter struct{ http.ResponseWriter }

func (w flushWriter) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.ResponseWriter.(http.Flusher).Flush()
	return n, err
}

// localChanges is a broadcast cursor: install it before reading status to
// avoid losing a completed auth/content operation between read and wait.
func (s *server) localChanges() <-chan struct{} {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.localChanged == nil {
		s.localChanged = make(chan struct{})
	}
	return s.localChanged
}
func (s *server) notifyLocal() {
	s.mu.Lock()
	if s.localChanged != nil {
		close(s.localChanged)
	}
	s.localChanged = make(chan struct{})
	s.mu.Unlock()
}
