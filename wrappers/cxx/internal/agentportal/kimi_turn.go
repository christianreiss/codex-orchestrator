package agentportal

import "time"

// kimiTurnState is the root Kimi turn as kimi-hooks-v1 reports it. It only
// feeds the Kimi account-switch restart (stop kimi-code, resume with -S),
// which must never stop a running turn: unknown counts as busy.
type kimiTurnState struct {
	nativeID string
	known    bool
	idle     bool
	// since is when the current state began (idle: the turn boundary).
	since time.Time
}

// kimiRootTurnIdle maps one kimi-hooks-v1 event to "no turn running".
// TurnStarted, prompts, tools and approvals are a turn in progress. Stop,
// StopFailure and Interrupt end it, and SessionEnd ends the process. A
// startup/resume/clear SessionStart is idle unless a turn was seen running
// before it; a compaction SessionStart keeps the previous state. Unknown
// events keep the state. The Stop poll hook reports Stop only when it does
// not continue the turn (agentbus runKimiPoll); a continuation starts with
// TurnStarted and is busy again.
func kimiRootTurnIdle(h ActivityHook, previous, quiet bool) (idle, ok bool) {
	switch h.Event {
	case "TurnStarted", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionResult":
		return false, true
	case "Stop", "StopFailure", "Interrupt", "SessionEnd":
		return true, true
	case "SessionStart":
		switch h.Source {
		case "startup", "resume", "clear", "":
			return previous || quiet, true
		}
		return previous, true
	}
	return previous, false
}

func (s kimiTurnState) next(h ActivityHook, quiet bool, now time.Time) kimiTurnState {
	previous := s.idle && s.known && s.nativeID == h.NativeID
	idle, ok := kimiRootTurnIdle(h, previous, quiet || s.nativeID != h.NativeID)
	if !ok {
		if s.nativeID != h.NativeID {
			return kimiTurnState{nativeID: h.NativeID}
		}
		return s
	}
	if s.known && s.nativeID == h.NativeID && s.idle == idle {
		return s
	}
	return kimiTurnState{nativeID: h.NativeID, known: true, idle: idle, since: now}
}

// KimiTurnIdle reports whether the hooks prove that no Kimi turn runs, and
// since when. known is false without hook evidence for the current native
// session (no portal, or hooks not yet seen).
func (r *ConnectionRuntime) KimiTurnIdle() (idle, known bool, since time.Time) {
	if r == nil || r.broker == nil {
		return false, false, time.Time{}
	}
	b := r.broker
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	if b.session == nil || b.session.Engine != "kimi" || b.nativeID == "" || !b.kimiTurn.known || b.kimiTurn.nativeID != b.nativeID {
		return false, false, time.Time{}
	}
	return b.kimiTurn.idle, true, b.kimiTurn.since
}

// NativeSessionID is the native session the broker has bound (Kimi:
// session_<UUID>), "" before SessionStart reported one.
func (r *ConnectionRuntime) NativeSessionID() string {
	if r == nil || r.broker == nil {
		return ""
	}
	b := r.broker
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	if b.pendingNativeID != "" {
		return ""
	}
	return b.nativeID
}

// NativeSessionReportedSince reports whether a SessionStart hook reported
// native session id after since: a kimi-code started then runs that session
// (the Kimi account-switch restart's successor confirmation).
func (r *ConnectionRuntime) NativeSessionReportedSince(id string, since time.Time) bool {
	if r == nil || r.broker == nil || id == "" {
		return false
	}
	b := r.broker
	b.nativeMu.Lock()
	defer b.nativeMu.Unlock()
	return b.nativeReportedID == id && !b.nativeReportedAt.Before(since)
}
