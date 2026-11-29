package agentportal

import (
	"context"
	"errors"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// ConnectionRuntime owns the local connection capability for one native launch.
// Auth/account leases remain with the engine launch machinery.
type ConnectionRuntime struct {
	session       *Session
	broker        *Broker
	ctx           context.Context
	restore       func()
	stopWatchdog  func()
	stopHeartbeat func()
	once          sync.Once
	closeErr      error
	startupErr    error
}

// StartConnection may return both a usable runtime and a startup error: pending
// registrations retain the existing recovery behavior of Session.Start. A runtime
// is always returned, including disabled/failing registration, to keep inherited
// capabilities scrubbed until Close; Session may be nil.
func StartConnection(ctx context.Context, cfg *config.Config, input StartInput) (*ConnectionRuntime, error) {
	restore := ScrubEnvironment()
	session, startErr := Start(ctx, cfg, input)
	recordStartupFailure("registration", startErr)
	if session == nil {
		return &ConnectionRuntime{ctx: ctx, restore: restore, stopHeartbeat: func() {}, startupErr: startErr}, startErr
	}
	session.watchdog = &watchdogFeed{}
	runtime := &ConnectionRuntime{session: session, ctx: session.withNativeControl(session.WithScheduleWatch(ctx)), restore: restore}
	runtime.stopWatchdog = session.startWatchdogFeed(runtime.ctx)
	broker, brokerErr := session.StartBroker(runtime.ctx)
	recordStartupFailure("connection", brokerErr)
	runtime.broker = broker
	runtime.startupErr = errors.Join(startErr, brokerErr)
	if broker != nil {
		restoreBroker := broker.ActivateEnvironment()
		runtime.restore = func() { restoreBroker(); restore() }
	}
	runtime.stopHeartbeat = session.StartHeartbeat(runtime.ctx)
	return runtime, errors.Join(startErr, brokerErr)
}

func (r *ConnectionRuntime) Session() *Session {
	if r == nil {
		return nil
	}
	return r.session
}
func (r *ConnectionRuntime) Context() context.Context { return r.ctx }
func (r *ConnectionRuntime) CodexMCPOverrides(headless bool) []string {
	if r == nil || r.broker == nil {
		return nil
	}
	return r.broker.CodexMCPOverrides(headless)
}

// Close releases the capability even if remote finalization fails. It never
// launches another session or retries execution to obtain a missing ACK.
func (r *ConnectionRuntime) Close(status, summary string) error {
	if r == nil {
		return nil
	}
	r.once.Do(func() {
		if r.stopWatchdog != nil {
			r.stopWatchdog()
		}
		// Keep the authenticated session attachment until the terminal receipt
		// completes. Disconnecting first turns a clean exit into connection-loss
		// reconciliation before Finish can commit. The native-control attachment
		// already ended with the native child; this preserves only session presence.
		// Finish cancels/rejects normal bridge operations before its HTTP request.
		defer r.stopHeartbeat()
		var brokerErr error
		if r.broker != nil {
			// A failure report the server never acknowledged goes out once
			// more, and what is still left rides on Finish (its last carrier:
			// no later process holds this session's bridge).
			flushCtx, flushCancel := context.WithTimeout(context.Background(), 2*time.Second)
			r.session.carryObservation(r.broker.flushObservations(flushCtx))
			flushCancel()
			brokerErr = r.broker.Close()
		}
		r.restore()
		// Finish also disables the relay server-side. A separate close heartbeat
		// adds a network round trip and can poison Finish with a terminal error.
		ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
		defer cancel()
		finishErr := r.session.FinishContext(ctx, status, summary)
		var portalErr *PortalError
		if errors.As(finishErr, &portalErr) && portalErr.Code == "agent_session_finished" {
			finishErr = nil // Already ended remotely; no resurrection or replay.
		}
		if finishErr == nil {
			r.broker.discardObservations()
		}
		r.closeErr = errors.Join(brokerErr, finishErr)
	})
	return r.closeErr
}
