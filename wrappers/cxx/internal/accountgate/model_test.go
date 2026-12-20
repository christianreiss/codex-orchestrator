package accountgate

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The root thread's model reaches model.json from SessionStart and from
// PostModelSwitch; a subagent's model is not the session's.
func TestHookRecordsRootModel(t *testing.T) {
	dir := gateDir(t)
	if _, ok := ReadModel(dir); ok {
		t.Fatal("model recorded before any hook ran")
	}
	// SessionStart without a model (after /clear) records nothing.
	Hook(dir, HookInput{Event: "SessionStart", SessionID: "s1", Source: "clear"})
	if _, ok := ReadModel(dir); ok {
		t.Fatal("SessionStart without a model recorded one")
	}
	Hook(dir, HookInput{Event: "SessionStart", SessionID: "s1", Source: "startup", Model: "claude-opus-5-5"})
	r, ok := ReadModel(dir)
	if !ok || r.Model != "claude-opus-5-5" || r.Session != "s1" || r.Event != "SessionStart" || r.At.IsZero() {
		t.Fatalf("SessionStart record = %+v, %v", r, ok)
	}
	// The gate's own SessionStart work still runs.
	if got := phase(t, dir, "s1", ""); got != PhaseIdle {
		t.Fatalf("SessionStart phase = %q", got)
	}
	// A subagent's SessionStart and model switch are ignored.
	Hook(dir, HookInput{Event: "SessionStart", SessionID: "s1", AgentID: "a1", Source: "startup", Model: "claude-haiku-5-5"})
	Hook(dir, HookInput{Event: "PostModelSwitch", SessionID: "s1", AgentID: "a1", ToModel: "claude-mythos-5-2"})
	if r, _ := ReadModel(dir); r.Model != "claude-opus-5-5" {
		t.Fatalf("subagent changed the session model: %+v", r)
	}
	// /model on the root thread.
	Hook(dir, HookInput{Event: "PostModelSwitch", SessionID: "s1", ToModel: "claude-mythos-5-2[1m]"})
	r, _ = ReadModel(dir)
	if r.Model != "claude-mythos-5-2[1m]" || r.Event != "PostModelSwitch" {
		t.Fatalf("PostModelSwitch record = %+v", r)
	}
	// A PostModelSwitch with no target changes nothing.
	Hook(dir, HookInput{Event: "PostModelSwitch", SessionID: "s1"})
	if r, _ := ReadModel(dir); r.Model != "claude-mythos-5-2[1m]" {
		t.Fatalf("empty switch overwrote the model: %+v", r)
	}
	// PostModelSwitch leaves the thread's phase alone.
	if got := phase(t, dir, "s1", ""); got != PhaseIdle {
		t.Fatalf("PostModelSwitch moved the phase to %q", got)
	}
	// model.json is no thread.
	if threads := Threads(dir); len(threads) != 1 {
		t.Fatalf("threads = %+v", threads)
	}
}

// The hook payload carries the fields Claude Code sends.
func TestHookInputDecodesModelFields(t *testing.T) {
	var in HookInput
	raw := `{"hook_event_name":"PostModelSwitch","session_id":"s","from_model":"claude-opus-5-5","to_model":"claude-mythos-5-2","requested_model":"mythos","source":"command"}`
	if err := json.Unmarshal([]byte(raw), &in); err != nil || in.ToModel != "claude-mythos-5-2" || in.Event != "PostModelSwitch" {
		t.Fatalf("PostModelSwitch input = %+v, %v", in, err)
	}
	in = HookInput{}
	raw = `{"hook_event_name":"SessionStart","session_id":"s","source":"startup","model":"claude-mythos-5-2"}`
	if err := json.Unmarshal([]byte(raw), &in); err != nil || in.Model != "claude-mythos-5-2" {
		t.Fatalf("SessionStart input = %+v, %v", in, err)
	}
}

// RunHook takes the payload from stdin.
func TestRunHookRecordsModel(t *testing.T) {
	dir := gateDir(t)
	t.Setenv(EnvDir, dir)
	RunHook(strings.NewReader(`{"hook_event_name":"PostModelSwitch","session_id":"s9","to_model":"claude-mythos-5-1","source":"picker"}`))
	if r, ok := ReadModel(dir); !ok || r.Model != "claude-mythos-5-1" || r.Session != "s9" {
		t.Fatalf("record = %+v, %v", r, ok)
	}
}

// NoteModel writes only on a change and never creates a gate directory.
func TestNoteModelWritesOnlyOnChange(t *testing.T) {
	dir := gateDir(t)
	now := time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC)
	if !NoteModel(dir, "claude-opus-5-5", "s1", "statusline", now) {
		t.Fatal("first note not written")
	}
	if NoteModel(dir, "claude-opus-5-5", "s1", "statusline", now.Add(time.Second)) {
		t.Fatal("unchanged model rewritten")
	}
	if r, _ := ReadModel(dir); !r.At.Equal(now) {
		t.Fatalf("unchanged note moved the time: %+v", r)
	}
	if !NoteModel(dir, "claude-mythos-5-2", "s1", "statusline", now.Add(2*time.Second)) {
		t.Fatal("changed model not written")
	}
	if r, _ := ReadModel(dir); r.Model != "claude-mythos-5-2" || r.Event != "statusline" {
		t.Fatalf("record = %+v", r)
	}
	if NoteModel(dir, "  ", "s1", "statusline", now) {
		t.Fatal("blank model written")
	}
	gone := filepath.Join(t.TempDir(), "ended.gate")
	if NoteModel(gone, "claude-opus-5-5", "s1", "statusline", now) {
		t.Fatal("wrote into a missing gate directory")
	}
	if _, err := os.Stat(gone); !os.IsNotExist(err) {
		t.Fatal("created a gate directory for an ended launch")
	}
}
