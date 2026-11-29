package codex

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/rtk"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeargs"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/nativeprocess"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/schedulewatch"
)

// selfExecutable is os.Executable; tests replace it to model a persona alias.
var selfExecutable = os.Executable

// receiverMCPOverrides renders the per-lifecycle cxx-agent MCP server. Codex
// spawns the command with argv[0] = that path, and cxx selects its persona
// from the basename, so it must name the common cxx dispatcher: a `cdx` path
// (what os.Executable keeps on macOS) answers `agent` with a usage error.
func receiverMCPOverrides(socket string) ([]string, error) {
	wrapper, err := selfExecutable()
	if err != nil {
		return nil, err
	}
	wrapper, err = layout.CommonExecutable(wrapper)
	if err != nil {
		return nil, err
	}
	return []string{"-c", "mcp_servers.cxx-agent.command=" + strconv.Quote(wrapper), "-c", `mcp_servers.cxx-agent.args=["agent","mcp","--auto"]`,
		"-c", "mcp_servers.cxx-agent.env.CXX_CODEX_SOCKET=" + strconv.Quote(socket)}, nil
}

// receiverExitError describes a receiver server that ended before opening its
// socket. A clean exit carries no error to wrap, and formatting nil with %w
// prints "%!w(<nil>)".
func receiverExitError(err error) error {
	if err == nil {
		return errors.New("native receiver server exited unexpectedly")
	}
	return fmt.Errorf("native receiver server exited: %w", err)
}

// ReceiverSwitchCapable reports whether a launch with these native arguments
// will run its TUI on a wrapper-owned app-server that a live account switch
// can restart: the receiver transport is on, both ends are a terminal and the
// command is the interactive TUI (a prompt, resume or fork) without a
// user --remote. The launch decides this before it reserves its account
// lease, as a capability only: the lease states `switch_modes: ["restart"]`
// once the backend is attached (ReceiverBackend.Attached) and the switch
// supervisor runs (accountpool.Context.ArmWhenReady).
func ReceiverSwitchCapable(cfg *config.Config, args []string, stdinTTY, stdoutTTY bool) bool {
	if cfg == nil || !cfg.AgentMessaging.ReceiverEnabled || !stdinTTY || !stdoutTTY {
		return false
	}
	if nativeargs.Has("codex", args, "--remote") {
		return false
	}
	// Command answers the first positional for Codex; a prompt is the TUI.
	switch command, _ := nativeargs.Command("codex", args); command {
	case "resume", "fork":
		return true
	default:
		return !nativeargs.IsCodexCommand(command)
	}
}

// The native TUI and receive adapter share this one app-server process. Its
// private socket lives beside the already protected portal broker socket.
func startReceiverServer(ctx context.Context, binary string, args, env []string, session *AuthSession, lease *ipc.Lock, extraLeases ...*ipc.Lock) ([]string, func(), error) {
	if nativeargs.Has("codex", args, "--remote") {
		return args, func() {}, fmt.Errorf("existing remote endpoint owns the native session")
	}
	// A terminal does not make exec/e/review interactive. Keep these commands on
	// the existing direct transport, with the caller's managed identity and
	// safety leases intact. Codex 0.171 also accepts --remote on exec, resume,
	// fork and review, but every --remote is refused before this point
	// (nativeargs.UnsupportedService); in-TUI /rc and /remote start an unmanaged
	// local daemon that no argv guard can see (documented gap, see
	// docs/interface-cdx.md).
	command, _ := nativeargs.Command("codex", args)
	if command == "exec" || command == "e" || command == "review" {
		return args, func() {}, nil
	}

	broker := os.Getenv("CXX_AGENT_PORTAL_SOCKET")
	if broker == "" {
		return args, func() {}, fmt.Errorf("private broker unavailable")
	}
	socket := filepath.Join(filepath.Dir(broker), "codex.sock")
	serverArgs := []string{"app-server", "--listen", "unix://" + socket}
	// MCP per-lifecycle overrides and engine configuration must be identical on
	// the server and TUI. Prompt text and interactive flags stay with the TUI.
	for i := 0; i < len(args) && args[i] != "--"; i++ {
		name, value, end := nativeargs.Option("codex", args, i)
		if name == "--config" {
			serverArgs = append(serverArgs, "-c", value)
		}
		i = end
	}

	overrides, err := receiverMCPOverrides(socket)
	if err != nil {
		return args, func() {}, err
	}
	serverArgs = append(serverArgs, overrides...)
	backend := receiverBackendFrom(ctx)
	if backend != nil {
		// A launch whose account may be switched by a backend restart resumes
		// its thread on another ChatGPT account. Upstream's (default-off,
		// under-development) check refuses exactly that resume; pin it off so
		// a rollout cannot turn every switch into a dead session.
		serverArgs = append(serverArgs, "-c", "features.cli_resume_account_check=false")
	}
	server := &receiverServer{ctx: ctx, binary: binary, args: serverArgs, env: env, session: session,
		leases: append([]*ipc.Lock{lease}, extraLeases...), socket: socket}
	if err := server.start(); err != nil {
		return args, func() {}, err
	}
	backend.attach(server)
	cleanup := func() {
		backend.detach(server)
		server.stop()
	}
	return append([]string{"--remote", "unix://" + socket}, args...), cleanup, nil
}

// receiverServer is one launch's wrapper-owned `codex app-server` on its
// private socket. It can be stopped and started again on the same socket
// (an account switch); the --remote TUI reconnects on its own.
type receiverServer struct {
	ctx     context.Context
	binary  string
	args    []string
	env     []string
	session *AuthSession
	leases  []*ipc.Lock
	socket  string

	cancel context.CancelFunc
	done   chan error
}

// receiverStartTimeout bounds how long a starting server may take to open
// its socket.
var receiverStartTimeout = 10 * time.Second

func (s *receiverServer) start() error {
	// A socket left by the previous process would read as ready below.
	_ = os.Remove(s.socket)
	serverCtx, cancel := context.WithCancel(s.ctx)
	cmd := exec.CommandContext(serverCtx, s.binary, s.args...)
	rtk.AttachContext(s.ctx, cmd)
	supervisor := nativeprocess.Prepare(serverCtx, cmd, true)
	cmd.Env = s.env
	// Bounded diagnostics without copying conversations or prompts to a log.
	diagnostic := newRingBuffer(4096)
	cmd.Stderr = diagnostic
	closeFiles, err := AttachAuthLeaseFiles(cmd, s.session, s.leases...)
	if err != nil {
		cancel()
		supervisor.Close()
		return err
	}
	if err = cmd.Start(); err != nil {
		cancel()
		_ = closeFiles()
		supervisor.Close()
		return err
	}
	_ = closeFiles()
	done := make(chan error, 1)
	stopWatch := schedulewatch.Start(s.ctx, cmd)
	go func() { err := cmd.Wait(); supervisor.Close(); stopWatch(); done <- err }()
	s.cancel, s.done = cancel, done
	deadline := time.NewTimer(receiverStartTimeout)
	defer deadline.Stop()
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case err := <-done:
			cancel()
			s.cancel, s.done = nil, nil
			return receiverExitError(err)
		case <-deadline.C:
			s.stop()
			return fmt.Errorf("native receiver server did not open its socket")
		case <-s.ctx.Done():
			s.stop()
			return s.ctx.Err()
		case <-tick.C:
			if _, err := os.Stat(s.socket); err == nil {
				return nil
			}
		}
	}
}

// running reports a started server process that has not exited.
func (s *receiverServer) running() bool {
	if s.done == nil {
		return false
	}
	select {
	case err := <-s.done:
		// Keep the result for stop, which waits on the channel.
		s.done <- err
		return false
	default:
		return true
	}
}

func (s *receiverServer) stop() {
	if s.cancel != nil {
		s.cancel()
		<-s.done
	}
	s.cancel, s.done = nil, nil
	_ = os.Remove(s.socket)
}

// ReceiverBackend is a launch's handle on its wrapper-owned app-server, for
// the live account switch (restart mode). The launch puts it on the context
// it runs Codex with (WithReceiverBackend); the receiver server attaches to
// it once its socket is open and detaches when the session ends. Every
// method is safe on a nil handle.
type ReceiverBackend struct {
	mu        sync.Mutex
	server    *receiverServer
	startedAt time.Time
	restarts  int
}

type receiverBackendKey struct{}

// WithReceiverBackend returns ctx carrying b for the receiver server.
func WithReceiverBackend(ctx context.Context, b *ReceiverBackend) context.Context {
	if b == nil {
		return ctx
	}
	return context.WithValue(ctx, receiverBackendKey{}, b)
}

func receiverBackendFrom(ctx context.Context) *ReceiverBackend {
	b, _ := ctx.Value(receiverBackendKey{}).(*ReceiverBackend)
	return b
}

// ErrNoReceiverBackend: the launch has no wrapper-owned app-server (yet, or
// any more), so there is nothing to restart.
var ErrNoReceiverBackend = errors.New("no wrapper-owned Codex app-server to restart")

func (b *ReceiverBackend) attach(s *receiverServer) {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.server, b.startedAt = s, time.Now()
	b.mu.Unlock()
}

// detach waits for a restart in progress, so the session's final stop never
// races one.
func (b *ReceiverBackend) detach(s *receiverServer) {
	if b == nil {
		return
	}
	b.mu.Lock()
	if b.server == s {
		b.server = nil
	}
	b.mu.Unlock()
}

// Attached reports that the launch's app-server exists (it may be down
// between the two halves of a restart that failed to start again).
func (b *ReceiverBackend) Attached() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.server != nil
}

// Socket is the app-server's socket path ("" without one).
func (b *ReceiverBackend) Socket() string {
	if b == nil {
		return ""
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.server == nil {
		return ""
	}
	return b.server.socket
}

// Running reports an attached app-server whose process is alive.
func (b *ReceiverBackend) Running() bool {
	if b == nil {
		return false
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.server != nil && b.server.running()
}

// StartedAt is when the current app-server process was started.
func (b *ReceiverBackend) StartedAt() time.Time {
	if b == nil {
		return time.Time{}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.startedAt
}

// receiverRestartAttempts bounds the starts of one restart.
const receiverRestartAttempts = 3

// Restart stops the app-server, runs between (the credential write) while no
// backend holds the old account in memory, and starts it again on the same
// socket with the same arguments and leases. The start is attempted whatever
// between returned; the error is the start's. The TUI is expected to reconnect
// by itself and resume its thread (not yet observed with a live TUI).
func (b *ReceiverBackend) Restart(between func()) error {
	return b.RestartIf(nil, between)
}

// RestartIf is Restart behind a last check: quiet runs under the backend's
// lock with the app-server's socket, immediately before the stop, and an
// error from it aborts the restart (nothing stopped, between not run) and is
// returned as is. quiet must not call back into b (Running, Socket and the
// other methods take the same lock).
//
// The app-server protocol (codex 0.172) has no way to stop admitting turns,
// and the --remote TUI starts them on the socket directly, so a turn the TUI
// starts after quiet's last answer and before the stop signal is still
// killed by the stop. RestartIf keeps that window to the length of quiet's
// own reads; it cannot close it.
func (b *ReceiverBackend) RestartIf(quiet func(socket string) error, between func()) error {
	if b == nil {
		return ErrNoReceiverBackend
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.server
	if s == nil {
		return ErrNoReceiverBackend
	}
	if quiet != nil {
		if err := quiet(s.socket); err != nil {
			return err
		}
	}
	s.stop()
	if between != nil {
		between()
	}
	err := b.startLocked(s)
	b.restarts++
	return err
}

// EnsureRunning starts an attached app-server that is down (a restart whose
// start failed); a running one is left alone.
func (b *ReceiverBackend) EnsureRunning() error {
	if b == nil {
		return ErrNoReceiverBackend
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	s := b.server
	if s == nil {
		return ErrNoReceiverBackend
	}
	if s.running() {
		return nil
	}
	s.stop()
	return b.startLocked(s)
}

func (b *ReceiverBackend) startLocked(s *receiverServer) error {
	var err error
	for attempt := 0; attempt < receiverRestartAttempts; attempt++ {
		if err = s.start(); err == nil {
			b.startedAt = time.Now()
			return nil
		}
		if s.ctx.Err() != nil {
			return err
		}
		select {
		case <-s.ctx.Done():
			return s.ctx.Err()
		case <-time.After(time.Duration(attempt+1) * 500 * time.Millisecond):
		}
	}
	return err
}
