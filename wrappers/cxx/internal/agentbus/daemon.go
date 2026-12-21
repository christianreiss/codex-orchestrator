package agentbus

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/clihelp"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"io"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"golang.org/x/net/websocket"
)

var daemonExecutable = os.Executable
var reconcileHostDaemon = ReconcileHostDaemon

// ReconcileConfiguredHostDaemon runs after managed sync and before a native
// launch. Disabled messaging and non-Linux hosts have no daemon to manage.
// Optional service failures remain visible without blocking a native session.
func ReconcileConfiguredHostDaemon(cfg *config.Config, output io.Writer) {
	if !hostDaemonApplies(cfg) {
		return
	}
	if err := reconcileHostDaemon(output, output); err != nil {
		fmt.Fprintln(output, "host daemon:", err)
	}
}

func hostDaemonApplies(cfg *config.Config) bool {
	return runtime.GOOS == "linux" && cfg != nil && cfg.AgentMessaging.Enabled && !cfg.EngineSuspended(cfg.Engine) && cfg.SourcePath() != "" && os.Getenv("CXX_DAEMON_OPERATION_ID") == "" && os.Getenv("CXX_AGENT_MESSAGING_MESSAGE_ID") == ""
}

// HostDaemonStatus is the boot-card view of one reconcile pass. Shown is false
// when this host has no managed daemon to report (not requested, not Linux).
type HostDaemonStatus struct {
	Shown     bool
	OK        bool
	Restarted bool
	Problem   string // one line for the card; empty when OK
	Output    string // captured systemctl output, for --verbose
}

// ReconcileConfiguredHostDaemonStatus reconciles like
// ReconcileConfiguredHostDaemon but captures the service output instead of
// writing it, so the launch card can show a single health dot.
func ReconcileConfiguredHostDaemonStatus(cfg *config.Config) HostDaemonStatus {
	if !hostDaemonApplies(cfg) {
		return HostDaemonStatus{}
	}
	var buf strings.Builder
	err := reconcileHostDaemon(&buf, &buf)
	out := strings.TrimSpace(buf.String())
	if err != nil {
		return HostDaemonStatus{Shown: true, Problem: "host daemon: " + err.Error(), Output: out}
	}
	if out == "" {
		// Not requested, or an unprivileged launch whose installed unit is current.
		return HostDaemonStatus{}
	}
	return HostDaemonStatus{Shown: true, OK: true, Restarted: strings.Contains(out, "· restarted"), Output: out}
}

type daemonSettings struct {
	Enabled         bool   `json:"enabled"`
	ResidentEnabled bool   `json:"resident_enabled"`
	ExpiresAt       string `json:"expires_at"`
	Username        string `json:"username"`
	MaxParallel     int    `json:"max_parallel"`
}
type daemonOperation struct {
	ID         string `json:"operation_id"`
	Claim      string `json:"claim_id"`
	Session    string `json:"session_id"`
	Engine     string `json:"engine"`
	Cwd        string `json:"cwd"`
	Title      string `json:"title"`
	Prompt     string `json:"prompt"`
	Address    string `json:"address"`
	Generation int    `json:"binding_generation"`
	Upstream   string `json:"upstream_session_id"`
	// Model is pinned per daemon session (Fleet Advisor); empty uses the host's.
	Model string `json:"model,omitempty"`
	// PermissionMode "plan" runs every turn in native plan mode (Claude, Grok);
	// empty or "default" passes no flag, so the host's rendered mode applies.
	PermissionMode string `json:"permission_mode,omitempty"`
	// Effort is pinned per daemon session like Model; empty passes no effort.
	Effort string `json:"effort,omitempty"`
}
type daemonResult struct {
	Status   string `json:"status"`
	Reply    string `json:"reply"`
	Upstream string `json:"upstream_session_id,omitempty"`
}
type daemonJournal struct {
	Operation daemonOperation `json:"operation"`
	Result    *daemonResult   `json:"result,omitempty"`
}
type daemonFrame struct {
	ID        string          `json:"id"`
	Type      string          `json:"type"`
	Result    json.RawMessage `json:"result"`
	Error     string          `json:"error"`
	Operation daemonOperation `json:"operation"`
}

// A server rejection confirms that this RPC did not grant a launch. Transport
// failures remain ambiguous and must retain the durable local journal.
type daemonRejection struct{ message string }

func (e *daemonRejection) Error() string { return e.message }

type daemonConnection struct {
	ws      *websocket.Conn
	mu      sync.Mutex
	pending map[string]chan daemonFrame
	done    chan struct{}
}

func (c *daemonConnection) rpc(ctx context.Context, kind string, payload any, out any) error {
	id := newUUID()
	ch := make(chan daemonFrame, 1)
	c.mu.Lock()
	c.pending[id] = ch
	c.mu.Unlock()
	defer func() { c.mu.Lock(); delete(c.pending, id); c.mu.Unlock() }()
	if err := websocket.JSON.Send(c.ws, map[string]any{"id": id, "type": kind, "payload": payload}); err != nil {
		return err
	}
	answer := func(result daemonFrame) error {
		if result.Error != "" {
			return &daemonRejection{message: result.Error}
		}
		if out != nil {
			return json.Unmarshal(result.Result, out)
		}
		return nil
	}
	select {
	case result := <-ch:
		return answer(result)
	case <-c.done:
		// An answer that came just before the connection closed still counts.
		select {
		case result := <-ch:
			return answer(result)
		default:
			return errors.New("daemon connection closed")
		}
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(30 * time.Second):
		return errors.New("daemon request timed out")
	}
}

// RunDaemonCommand controls only the explicitly enabled host execution service.
func RunDaemonCommand(args []string, stdout, stderr io.Writer, version string) int {
	if clihelp.Requested(args) {
		fmt.Fprintln(stdout, "Usage: cxx daemon install|status|start|stop|uninstall|run")
		return 0
	}
	if runtime.GOOS != "linux" {
		fmt.Fprintln(stderr, "host daemon requires Linux/systemd")
		return 1
	}
	if len(args) > 0 && args[0] == "reconcile" {
		return runDaemonReconcileCommand(args[1:], stdout, stderr)
	}
	if len(args) != 1 {
		fmt.Fprintln(stderr, "usage: cxx daemon install|status|start|stop|uninstall|run")
		return 2
	}
	var err error
	if args[0] == "run" {
		err = runHostDaemon(context.Background(), version, stdout, stderr)
	} else {
		err = daemonService(args[0], stdout, stderr)
	}
	if err != nil {
		fmt.Fprintln(stderr, "cxx daemon:", err)
		return 1
	}
	return 0
}

func daemonConfig(ctx context.Context) (map[string]*config.Config, *relayClient, daemonSettings, error) {
	configs, seed, err := workerLoadConfigs()
	if err != nil {
		return nil, nil, daemonSettings{}, err
	}
	if seed == nil {
		return nil, nil, daemonSettings{}, errors.New("no signed messaging-enabled engine config available")
	}
	client, err := newRelayClient(seed)
	if err != nil {
		return nil, nil, daemonSettings{}, err
	}
	var settings daemonSettings
	err = doJSON(ctx, client.http, client.baseURL, http.MethodGet, "/host/daemon/config", nil, map[string]string{"X-API-Key": client.apiKey}, &settings)
	if err == nil {
		err = rememberDaemonDeadline(settings)
		if deadlineExpired(settings.ExpiresAt, time.Now()) {
			settings.Enabled = false
		}
	}
	return configs, client, settings, err
}

// runDaemonReconcileCommand is the hidden `cxx daemon reconcile`. With
// --update-only and --sha256 it is what an unprivileged reconcile runs through
// `sudo -n`: it refreshes an installed service with exactly the wrapper bytes
// the caller verified, and never installs one or changes its account.
func runDaemonReconcileCommand(args []string, stdout, stderr io.Writer) int {
	updateOnly, expect := false, ""
	for i := 0; i < len(args); i++ {
		switch {
		case args[i] == "--update-only":
			updateOnly = true
		case args[i] == "--sha256" && i+1 < len(args):
			i++
			expect = args[i]
		default:
			fmt.Fprintln(stderr, "usage: cxx daemon reconcile [--update-only --sha256 HEX]")
			return 2
		}
	}
	var err error
	switch {
	case !updateOnly && expect == "":
		err = ReconcileHostDaemon(stdout, stderr)
	case !updateOnly || len(expect) != 64:
		fmt.Fprintln(stderr, "usage: cxx daemon reconcile [--update-only --sha256 HEX]")
		return 2
	case daemonEUID() != 0:
		err = errors.New("system daemon management requires root")
	default:
		err = installHostDaemon(daemonModeUpdate, expect, stdout, stderr)
	}
	if errors.Is(err, errDaemonRestartDeferred) {
		return daemonDeferredExit // staged; the output says why the restart waits
	}
	if err != nil {
		fmt.Fprintln(stderr, "cxx daemon:", err)
		return 1
	}
	return 0
}

// ReconcileHostDaemon is called after wrapper sync. As root it stages the
// service and restarts it only when idle; unprivileged it updates an installed
// service through `sudo -n` where that is permitted (unprivilegedDaemonReconcile).
// Existing per-user messaging remains independent.
func ReconcileHostDaemon(stdout, stderr io.Writer) error {
	if daemonEUID() == 0 {
		return installHostDaemon(daemonModeReconcile, "", stdout, stderr)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, _, settings, err := daemonLoadConfig(ctx)
	if err != nil {
		return err
	}
	if !settings.Enabled {
		return nil
	} // the connected service drains itself
	return unprivilegedDaemonReconcile(stdout)
}

func daemonBinaryPending(wrapper, installed string) error {
	candidate, candidateErr := fileSHA256(wrapper)
	current, currentErr := fileSHA256(installed)
	if candidateErr != nil || currentErr != nil {
		return errors.New("daemon update unverified: run 'sudo cxx daemon install' to reconcile the system service")
	}
	if candidate != current {
		return errors.New("daemon update pending: installed binary differs from this wrapper; run 'sudo cxx daemon install'")
	}
	return nil
}

func daemonService(action string, stdout, stderr io.Writer) error {
	if action == "status" {
		return daemonSystemctl(stdout, stderr, "status", daemonServiceUnit)
	}
	if daemonEUID() != 0 {
		return errors.New("system daemon management requires root")
	}
	switch action {
	case "start", "stop":
		return daemonSystemctl(stdout, stderr, action, daemonServiceUnit)
	case "uninstall":
		if err := daemonSystemctl(stdout, stderr, "disable", "--now", daemonServiceUnit); err != nil {
			return err
		}
		for _, path := range []string{daemonUnitPath, daemonDeploymentMarker(), daemonRestartPendingPath()} {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				return err
			}
		}
		return daemonSystemctl(stdout, stderr, "daemon-reload")
	case "install":
		return installHostDaemon(daemonModeInstall, "", stdout, stderr)
	default:
		return fmt.Errorf("unknown daemon action %q", action)
	}
}

// systemd treats WorkingDirectory as a path, not a quoted command argument.
// Its tilde form resolves the configured service user's home without escaping.
func hostDaemonUnit(username, home, environment, installed string) string {
	return fmt.Sprintf("[Unit]\nDescription=Codex Orchestrator optional host daemon\nAfter=network-online.target\nWants=network-online.target\n[Service]\nType=simple\nUser=%s\nWorkingDirectory=~\nEnvironment=%s\n%sExecStart=%s daemon run\nRestart=on-failure\nRestartSec=5\nUMask=0077\nKillMode=control-group\nTimeoutStopSec=45\n[Install]\nWantedBy=multi-user.target\n", username, systemdQuote("HOME="+home), environment, systemdQuote(installed))
}

func daemonStateDir() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	dir := filepath.Join(home, ".cxx", "daemon")
	return dir, os.MkdirAll(dir, 0700)
}
func saveDaemonJournal(dir string, j daemonJournal) error {
	body, err := json.Marshal(j)
	if err != nil {
		return err
	}
	if err := writeProtectedFile(filepath.Join(dir, j.Operation.ID+".json"), body); err != nil {
		return err
	}
	parent, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer parent.Close()
	return parent.Sync()
}

func runHostDaemon(parent context.Context, version string, stdout, stderr io.Writer) error {
	ctx, cancel := signal.NotifyContext(parent, os.Interrupt, syscall.SIGTERM)
	defer cancel()
	dir, err := daemonStateDir()
	if err != nil {
		return err
	}
	lock, err := ipc.TryAcquireExclusivePath(filepath.Join(dir, "daemon.lock"))
	if err != nil {
		return err
	}
	defer lock.Release()
	instancePath := filepath.Join(dir, "instance")
	raw, _ := os.ReadFile(instancePath)
	instance := strings.TrimSpace(string(raw))
	if instance == "" {
		instance = newUUID()
		if err := writeProtectedFile(instancePath, []byte(instance)); err != nil {
			return err
		}
	}
	recoverDaemonPeerReceipts(dir)
	updates := newDaemonSelfUpdate(dir, stderr)
	updateTick := time.NewTicker(daemonUpdateCheckEvery)
	defer updateTick.Stop()
	active := map[string]context.CancelFunc{}
	var activeMu sync.Mutex
	var workers sync.WaitGroup
	defer func() {
		cancel()
		activeMu.Lock()
		for _, stop := range active {
			stop()
		}
		activeMu.Unlock()
		workers.Wait()
	}()
	workers.Add(1)
	go func() {
		defer workers.Done()
		runDaemonPeers(ctx, version, &activeMu, active, stderr)
	}()
	var connectionMu sync.Mutex
	var connection *daemonConnection
	complete := func(j daemonJournal) {
		connectionMu.Lock()
		c := connection
		connectionMu.Unlock()
		if c == nil {
			return
		}
		if err := c.rpc(ctx, "complete", map[string]any{"operation_id": j.Operation.ID, "claim_id": j.Operation.Claim, "result": j.Result}, nil); err == nil {
			_ = os.Remove(filepath.Join(dir, j.Operation.ID+".json"))
		}
	}
	reconnect := backoff.New(relayRetryFirst, relayRetryMax)
	retry := func(err error) bool { return reconnectWait(ctx, reconnect.Next(retryHint(err))) }
	for ctx.Err() == nil {
		if drainForUpdate(updates, &activeMu, active, cancel) {
			return errDaemonUpdateRestart
		}
		activeMu.Lock()
		noActiveWork := len(active) == 0
		activeMu.Unlock()
		if daemonLocalExpired() && noActiveWork && len(pendingDaemonReceipts(dir)) == 0 {
			return nil
		}
		configs, client, settings, err := daemonConfig(ctx)
		if err != nil {
			fmt.Fprintln(stderr, "daemon configuration unavailable:", err)
			if !retry(err) {
				break
			}
			continue
		}
		activeMu.Lock()
		count := len(active)
		activeMu.Unlock()
		pendingJournals := pendingDaemonReceipts(dir)
		if (!settings.Enabled || daemonLocalExpired()) && count == 0 && len(pendingJournals) == 0 {
			return nil
		}
		if settings.Username != currentUserName() {
			return errors.New("configured daemon user differs from current user")
		}
		ws, err := dialDaemonConnection(ctx, client)
		if err != nil {
			fmt.Fprintln(stderr, "daemon connection unavailable:", err)
			if !retry(err) {
				break
			}
			continue
		}
		ws.MaxPayloadBytes = 2 * 1024 * 1024
		c := &daemonConnection{ws: ws, pending: map[string]chan daemonFrame{}, done: make(chan struct{})}
		connectionMu.Lock()
		connection = c
		connectionMu.Unlock()
		incoming := make(chan daemonOperation, 64)
		go func() {
			defer close(c.done)
			for {
				var frame daemonFrame
				if websocket.JSON.Receive(ws, &frame) != nil {
					return
				}
				if frame.Type == "operation" {
					select {
					case incoming <- frame.Operation:
					case <-ctx.Done():
						return
					}
				} else {
					c.mu.Lock()
					ch := c.pending[frame.ID]
					c.mu.Unlock()
					if ch != nil {
						select {
						case ch <- frame:
						default:
						}
					}
				}
			}
		}()
		engines := daemonReadyEngines(configs)
		var hello struct {
			Settings daemonSettings `json:"settings"`
		}
		err = c.rpc(ctx, "hello", map[string]any{"instance_id": instance, "username": settings.Username, "version": version, "engines": engines, "error": nil, "permission_mode_version": daemonPermissionModeVersion, "effort_version": daemonEffortVersion}, &hello)
		if err != nil {
			fmt.Fprintln(stderr, "daemon registration rejected:", err)
			ws.Close()
			if !retry(err) {
				break
			}
			continue
		}
		settings = hello.Settings
		if err := rememberDaemonDeadline(settings); err != nil {
			ws.Close()
			return err
		}
		reconnect.Connected()
		fmt.Fprintln(stdout, "host daemon connected")
		replayDaemonPeerReceipts(ctx, client)
		// An accepted launch found after process restart is ambiguous, never replayed.
		files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
		for _, path := range files {
			if filepath.Base(path) == "deadline.json" {
				continue
			}
			data, e := os.ReadFile(path)
			if e != nil {
				continue
			}
			var j daemonJournal
			if json.Unmarshal(data, &j) != nil {
				continue
			}
			activeMu.Lock()
			_, running := active[j.Operation.Session]
			activeMu.Unlock()
			if running {
				continue
			}
			if j.Result == nil {
				j.Result = &daemonResult{Status: "unknown", Reply: "Daemon restarted before a durable result; work was not repeated."}
				_ = saveDaemonJournal(dir, j)
			}
			complete(j)
		}
		state, stateErr := communicator.DialState(ctx, client.baseURL, communicator.StateScope{Topic: "daemon", NativeInstanceID: instance}, communicator.StateAuth{})
		// Without a communicator the loop below sends heartbeats instead.
		if stateErr != nil && communicator.StateRequired(client.baseURL) {
			fmt.Fprintln(stderr, "daemon state connection unavailable:", stateErr)
			ws.Close()
			if !retry(stateErr) {
				break
			}
			continue
		}
		stateRevision := ""
		stateConfigRevision := ""
		localStateChanged := make(chan struct{}, 1)
		ticker := time.NewTicker(15 * time.Second)
		stateTimer := time.NewTimer(time.Hour)
		stateTimer.Stop()
		restartForUpdate := false
	loop:
		for {
			var changed <-chan struct{}
			tick := ticker.C
			if state != nil {
				ticker.Stop()
				tick = nil
				var view struct {
					Settings       daemonSettings `json:"settings"`
					Stop           []string       `json:"stop"`
					ConfigRevision string         `json:"config_revision"`
				}
				frame, wake, live := state.Snapshot(&view)
				changed = wake
				if !live {
					break loop
				}
				if frame.Revision != stateRevision {
					stateRevision = frame.Revision
					settings = view.Settings
					if err := rememberDaemonDeadline(settings); err != nil {
						break loop
					}
					activeMu.Lock()
					for _, id := range view.Stop {
						if stop := active[id]; stop != nil {
							stop()
						}
					}
					activeMu.Unlock()
					if view.ConfigRevision != stateConfigRevision {
						stateConfigRevision = view.ConfigRevision
						if local, _, err := loadMessagingConfigs(); err == nil && len(local) > 0 {
							configs = local
							engines = daemonReadyEngines(configs)
						}
					}
				}
				activeMu.Lock()
				count := len(active)
				activeMu.Unlock()
				if (!settings.Enabled || daemonLocalExpired()) && count == 0 && len(pendingDaemonReceipts(dir)) == 0 {
					state.Close()
					ws.Close()
					return nil
				}
				// Retry only while a journal is pending; otherwise wake at the
				// actual daemon authorization deadline or a state transition.
				delay := time.Duration(0)
				if len(pendingDaemonReceipts(dir)) > 0 {
					delay = 15 * time.Second
				}
				if settings.ExpiresAt != "" {
					if due, e := time.Parse(time.RFC3339Nano, settings.ExpiresAt); e == nil {
						left := time.Until(due)
						if left < 0 {
							left = 0
						}
						if delay == 0 || left < delay {
							delay = left
						}
						if left == 0 {
							settings.Enabled = false
						}
					}
				}
				if delay > 0 {
					stateTimer.Reset(delay)
					tick = stateTimer.C
				}
			}
			select {
			case <-changed:
				stateTimer.Stop()
				continue
			case <-localStateChanged:
				stateTimer.Stop()
				// The last operation may just have ended: a staged update
				// restarts now instead of at the next check.
				if drainForUpdate(updates, &activeMu, active, cancel) {
					restartForUpdate = true
					break loop
				}
				continue
			case <-updateTick.C:
				if drainForUpdate(updates, &activeMu, active, cancel) {
					restartForUpdate = true
					break loop
				}
				continue
			case <-ctx.Done():
				break loop
			case <-c.done:
				break loop
			case op := <-incoming:
				if daemonLocalExpired() || !settings.Enabled {
					continue
				}
				activeMu.Lock()
				_, running := active[op.Session]
				activeMu.Unlock()
				if running {
					continue
				}
				if _, err := os.Stat(filepath.Join(dir, op.ID+".json")); err == nil {
					continue
				}
				j := daemonJournal{Operation: op}
				if err := saveDaemonJournal(dir, j); err != nil {
					fmt.Fprintln(stderr, "daemon journal:", err)
					continue
				}
				if err := c.rpc(ctx, "accept", map[string]any{"operation_id": op.ID, "claim_id": op.Claim}, nil); err != nil {
					var rejected *daemonRejection
					if errors.As(err, &rejected) {
						_ = os.Remove(filepath.Join(dir, op.ID+".json"))
					} else {
						_ = ws.Close()
					}
					continue
				}
				runCtx, stop := context.WithCancel(ctx)
				activeMu.Lock()
				active[op.Session] = stop
				activeMu.Unlock()
				workers.Add(1)
				go func() {
					defer workers.Done()
					result := runDaemonOperationLogged(runCtx, op, stderr)
					j.Result = &result
					if err := saveDaemonJournal(dir, j); err != nil {
						fmt.Fprintln(stderr, "daemon result journal:", err)
					} else {
						complete(j)
					}
					activeMu.Lock()
					delete(active, op.Session)
					activeMu.Unlock()
					select {
					case localStateChanged <- struct{}{}:
					default:
					}
					stop()
				}()
			case <-tick:
				replayDaemonPeerReceipts(ctx, client)
				if daemonLocalExpired() {
					settings.Enabled = false
				}
				if state == nil {
					if refreshed, _, _, e := daemonConfig(ctx); e == nil {
						configs = refreshed
						engines = daemonReadyEngines(configs)
					}
				}
				var heartbeat struct {
					Settings daemonSettings `json:"settings"`
					Stop     []string       `json:"stop"`
				}
				activeMu.Lock()
				activeSessions := make([]string, 0, len(active))
				for id := range active {
					activeSessions = append(activeSessions, id)
				}
				activeMu.Unlock()
				if state == nil {
					if err := c.rpc(ctx, "heartbeat", map[string]any{"engines": engines, "error": nil, "active_sessions": activeSessions}, &heartbeat); err != nil {
						break loop
					}
				} else {
					heartbeat.Settings = settings
				}
				activeMu.Lock()
				for _, id := range heartbeat.Stop {
					if stop := active[id]; stop != nil {
						stop()
					}
				}
				count := len(active)
				activeMu.Unlock()
				pendingJournals := pendingDaemonReceipts(dir)
				settings = heartbeat.Settings
				if err := rememberDaemonDeadline(settings); err != nil {
					break loop
				}
				if (!settings.Enabled || daemonLocalExpired()) && count == 0 && len(pendingJournals) == 0 {
					ticker.Stop()
					ws.Close()
					return nil
				}
				// Retry receipts without rerunning the native process.
				files, _ := filepath.Glob(filepath.Join(dir, "*.json"))
				for _, path := range files {
					if filepath.Base(path) == "deadline.json" {
						continue
					}
					data, e := os.ReadFile(path)
					if e != nil {
						continue
					}
					var j daemonJournal
					if json.Unmarshal(data, &j) == nil && j.Result != nil {
						complete(j)
					}
				}
			}
		}
		stateTimer.Stop()
		if state != nil {
			state.Close()
		}
		ticker.Stop()
		ws.Close()
		connectionMu.Lock()
		if connection == c {
			connection = nil
		}
		connectionMu.Unlock()
		if restartForUpdate {
			return errDaemonUpdateRestart
		}
		if !retry(nil) {
			break
		}
	}
	return nil
}

func runDaemonOperation(ctx context.Context, op daemonOperation) daemonResult {
	return runDaemonOperationLogged(ctx, op, io.Discard)
}

// daemonNativeLogLimit bounds what one failed operation writes to the daemon
// log: the tail of native stderr and the engine's own error events.
const daemonNativeLogLimit = 2048

// runDaemonOperationLogged runs op and, when the native process fails, writes
// one redacted line with its stderr tail and engine error events to log (the
// daemon's own stderr: journald, or the advisor container's log). The caller
// only ever sees the fixed exit status (advisorFailureDiagnostic); without
// this line a failing engine left no evidence anywhere (feedback 1f49125e).
func runDaemonOperationLogged(ctx context.Context, op daemonOperation, log io.Writer) daemonResult {
	if op.Cwd == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return daemonResult{Status: "failed", Reply: "Service user home directory unavailable"}
		}
		op.Cwd = home
	}
	if !filepath.IsAbs(op.Cwd) {
		return daemonResult{Status: "failed", Reply: "Working directory must be absolute"}
	}
	info, err := os.Stat(op.Cwd)
	if err != nil || !info.IsDir() {
		return daemonResult{Status: "failed", Reply: "Working directory does not exist"}
	}
	if _, known := headlessEngines[op.Engine]; !known {
		return daemonResult{Status: "failed", Reply: "Unknown engine"}
	}
	if op.Upstream != "" {
		lockPath, err := writerLockPath(op.Engine, op.Upstream)
		if err != nil {
			return daemonResult{Status: "failed", Reply: "Native session lock unavailable"}
		}
		lock, err := ipc.TryAcquireExclusivePath(lockPath)
		if err != nil {
			return daemonResult{Status: "failed", Reply: "Native session already has a writer"}
		}
		defer lock.Release()
	}
	exe, err := daemonExecutable()
	if err != nil {
		return daemonResult{Status: "failed", Reply: err.Error()}
	}
	env := []string{"CXX_DAEMON_OPERATION_ID=" + op.ID, "CXX_DAEMON_CLAIM_ID=" + op.Claim}
	if op.Address != "" {
		env = append(env, "CXX_AGENT_MESSAGING_ADDRESS="+op.Address, "CXX_AGENT_MESSAGING_BINDING_GENERATION="+strconv.Itoa(op.Generation), "CXX_AGENT_MESSAGING_CONTINUITY=native", "CXX_AGENT_MESSAGING_UPSTREAM_SESSION_ID="+op.Upstream)
	}
	if op.Upstream != "" {
		// This parent holds the writer lock until the child has exited.
		env = append(env, "CXX_DAEMON_NATIVE_WRITER_ID="+op.Upstream)
	}
	stderrTail := &tailBuffer{limit: daemonNativeLogLimit}
	native := headlessRun{
		Engine: op.Engine, Upstream: op.Upstream, Model: op.Model, PermissionMode: op.PermissionMode, Effort: op.Effort,
		Prompt: op.Prompt + "\n\nSession title: " + op.Title, Dir: op.Cwd, Executable: exe, Env: env, Stderr: stderrTail,
	}.run(ctx)
	switch {
	case native.Started && ctx.Err() != nil:
		return daemonResult{Status: "stopped", Reply: "Remote process stopped"}
	case !native.Started:
		return daemonResult{Status: "failed", Reply: native.Err.Error()}
	case native.Err != nil:
		failure := fmt.Sprintf("Native process exited unsuccessfully; exit_status=%d", native.ExitCode)
		if native.Startup != "" {
			failure += "; " + native.Startup
		}
		logDaemonNativeFailure(log, op, failure, stderrTail.Bytes(), native.EngineErrors)
		return daemonResult{Status: "failed", Reply: failure, Upstream: native.NativeID}
	case native.Reply == "" || native.NativeID == "":
		return daemonResult{Status: "unknown", Reply: "Native process ended without a verifiable session result"}
	}
	return daemonResult{Status: "completed", Reply: truncateDaemonReply(native.Reply), Upstream: native.NativeID}
}

func logDaemonNativeFailure(log io.Writer, op daemonOperation, failure string, stderr []byte, engineErrors []map[string]any) {
	detail := strings.Join(strings.Fields(string(stderr)), " ")
	if detail == "" {
		detail = "(empty)"
	}
	line := fmt.Sprintf("daemon operation %s (%s, model %q): %s; native stderr: %s", op.ID, op.Engine, op.Model, failure, detail)
	if len(engineErrors) > 0 {
		if raw, err := json.Marshal(engineErrors); err == nil {
			errorsText := string(raw)
			if len(errorsText) > daemonNativeLogLimit {
				errorsText = errorsText[len(errorsText)-daemonNativeLogLimit:]
			}
			line += "; engine errors: " + errorsText
		}
	}
	fmt.Fprintln(log, redactSecrets(line))
}

// daemonReplyMaxRunes bounds a reply; daemonReplyTailRunes of it come from the end, where
// a Fleet Advisor answer carries its verdict block.
const (
	daemonReplyMaxRunes  = 99_000
	daemonReplyTailRunes = 8_000
)

func truncateDaemonReply(reply string) string {
	runes := []rune(reply)
	if len(runes) <= daemonReplyMaxRunes {
		return reply
	}
	head := runes[:daemonReplyMaxRunes-daemonReplyTailRunes]
	tail := runes[len(runes)-daemonReplyTailRunes:]
	return string(head) + "\n[Remote result truncated; the end follows. See the native session for the full output.]\n" + string(tail)
}

func daemonReadyEngines(configs map[string]*config.Config) []string {
	engines := []string{}
	for engine := range configs {
		var err error
		switch engine {
		case config.EngineCodex:
			_, err = codex.FindCLI()
		case config.EngineClaude:
			_, err = claude.FindCLI()
		case config.EngineGrok:
			_, err = grok.FindCLI()
		case config.EngineKimi:
			_, err = findKimiCLI()
		default:
			continue
		}
		if err == nil {
			engines = append(engines, engine)
		}
	}
	return engines
}

func pendingDaemonReceipts(dir string) []string {
	all, _ := filepath.Glob(filepath.Join(dir, "*.json"))
	work := make([]string, 0, len(all))
	for _, path := range all {
		if filepath.Base(path) != "deadline.json" {
			work = append(work, path)
		}
	}
	peers, _ := filepath.Glob(filepath.Join(dir, "receipts", "*.json"))
	return append(work, peers...)
}

// daemonAccountConfigPath keeps the unit on the daemon account's own configs.
// The configs loaded here belong to whoever runs the install; when that is
// root installing a daemon for chris, root's paths made the daemon fail with
// "no active signed engine config available for residence" (feedback
// d69d6e38). A path already under the daemon's home is used as is; otherwise
// the account's default path is used when that file exists.
func daemonAccountConfigPath(loaded, engine, home string) (string, bool) {
	if home != "" && strings.HasPrefix(filepath.Clean(loaded), filepath.Clean(home)+string(filepath.Separator)) {
		return loaded, true
	}
	d, ok := engines.Lookup(engine)
	if !ok || home == "" {
		return "", false
	}
	candidate := filepath.Join(home, ".config", "codex-orchestrator", d.ConfigFile)
	if _, err := os.Stat(candidate); err != nil {
		return "", false
	}
	return candidate, true
}
