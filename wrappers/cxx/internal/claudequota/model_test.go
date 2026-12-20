package claudequota

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
)

func renderWith(t *testing.T, payload string) {
	t.Helper()
	var stdout, stderr bytes.Buffer
	if code := RunCommand(strings.NewReader(payload), &stdout, &stderr); code != 0 || stdout.Len() == 0 {
		t.Fatalf("statusline exit %d, output %q", code, stdout.String())
	}
}

// The statusline records the session's live model in the launch's gate when
// it differs, so an interactive /model reaches the lease holder even without
// a PostModelSwitch hook.
func TestStatusLineRecordsModelChange(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	gate := filepath.Join(t.TempDir(), "lease.gate")
	if err := os.MkdirAll(gate, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv(accountgate.EnvDir, gate)

	renderWith(t, `{"session_id":"s1","model":{"id":"claude-opus-5-5","display_name":"Opus 5.5"}}`)
	first, ok := accountgate.ReadModel(gate)
	if !ok || first.Model != "claude-opus-5-5" || first.Session != "s1" || first.Event != "statusline" {
		t.Fatalf("first render recorded %+v, %v", first, ok)
	}
	// An unchanged model is not rewritten on every render.
	renderWith(t, `{"session_id":"s1","model":{"id":"claude-opus-5-5","display_name":"Opus 5.5"}}`)
	if again, _ := accountgate.ReadModel(gate); !again.At.Equal(first.At) {
		t.Fatalf("unchanged model rewritten: %+v -> %+v", first, again)
	}
	renderWith(t, `{"session_id":"s1","model":{"id":"claude-mythos-5-2","display_name":"Mythos"}}`)
	if changed, _ := accountgate.ReadModel(gate); changed.Model != "claude-mythos-5-2" {
		t.Fatalf("model change not recorded: %+v", changed)
	}
	// A payload without a model id leaves the record alone.
	renderWith(t, `{"session_id":"s1","model":{"display_name":"Mythos"}}`)
	if kept, _ := accountgate.ReadModel(gate); kept.Model != "claude-mythos-5-2" {
		t.Fatalf("empty id overwrote the record: %+v", kept)
	}
}

// Outside a managed launch (no gate in the environment) nothing is written.
func TestStatusLineWithoutGateWritesNoModel(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv(accountgate.EnvDir, "")
	renderWith(t, `{"session_id":"s1","model":{"id":"claude-mythos-5-2"}}`)
	_ = filepath.WalkDir(home, func(path string, d os.DirEntry, err error) error {
		if err == nil && !d.IsDir() && d.Name() == "model.json" {
			t.Errorf("model written without a gate: %s", path)
		}
		return nil
	})
}
