package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
)

func adoptionCredentials(access string) json.RawMessage {
	raw, _ := json.Marshal(map[string]any{"claudeAiOauth": map[string]any{"accessToken": access, "refreshToken": "refresh-" + access, "expiresAt": time.Now().Add(time.Hour).UnixMilli(), "scopes": []string{"user:inference"}}})
	return raw
}

// adoptionFixture is a gate directory and a credentials file written at
// written; the file holds committed unless current is changed.
func adoptionFixture(t *testing.T, written time.Time) (*claudeAdoption, *atomic.Bool, *atomic.Value) {
	t.Helper()
	dir := t.TempDir()
	gate := filepath.Join(dir, "lease.gate")
	if err := accountgate.Prepare(gate); err != nil {
		t.Fatal(err)
	}
	authPath := filepath.Join(dir, ".credentials.json")
	committed := adoptionCredentials("access-new")
	if !claude.SameCredentialPair(committed, committed) {
		t.Fatal("fixture credentials are not a runnable pair")
	}
	if err := os.WriteFile(authPath, committed, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(authPath, written, written); err != nil {
		t.Fatal(err)
	}
	var repair atomic.Bool
	var current atomic.Value
	current.Store(committed)
	return &claudeAdoption{gateDir: gate, authPath: authPath, committed: committed, repairPending: repair.Load,
		current: func() (json.RawMessage, bool) { return current.Load().(json.RawMessage), true }, now: time.Now}, &repair, &current
}

func gateHook(t *testing.T, s *claudeAdoption, event string) {
	t.Helper()
	accountgate.Hook(s.gateDir, accountgate.HookInput{Event: event, SessionID: "session-1"})
}

func TestClaudeAdoptionNeedsAModelRequestBoundaryAfterTheRewrite(t *testing.T) {
	s, repair, current := adoptionFixture(t, time.Now().Add(-time.Second))
	if s.seen() {
		t.Fatal("seen without any hook")
	}
	// A tool runs: its model request may have been sent before the write.
	gateHook(t, s, "PreToolUse")
	if s.seen() {
		t.Fatal("a tool phase counted as a request boundary")
	}
	gateHook(t, s, "PostToolBatch")
	if !s.seen() {
		t.Fatal("a model request boundary after the rewrite not seen")
	}
	// The file changed after that boundary: the boundary proves nothing.
	later := time.Now().Add(time.Second)
	if err := os.Chtimes(s.authPath, later, later); err != nil {
		t.Fatal(err)
	}
	if s.seen() {
		t.Fatal("a boundary before the file's last change counted")
	}
	earlier := time.Now().Add(-time.Second)
	if err := os.Chtimes(s.authPath, earlier, earlier); err != nil {
		t.Fatal(err)
	}
	// A raised repair flag shows no adoption.
	repair.Store(true)
	if s.seen() {
		t.Fatal("seen with the repair flag set")
	}
	repair.Store(false)
	// Another login in the file than the one written (a late refresh of the
	// account left, or a rotation): only once the sync had time to flag it.
	current.Store(adoptionCredentials("access-other"))
	if s.seen() {
		t.Fatal("a fresh foreign change counted")
	}
	s.now = func() time.Time { return time.Now().Add(claudeAdoptionSettle) }
	if !s.seen() {
		t.Fatal("a settled change of the bound account not accepted")
	}
	// A launch without gate hooks has no signal at all.
	s.gateDir = ""
	if s.seen() {
		t.Fatal("seen without a gate")
	}
}

type adoptionRecorder struct {
	mu     sync.Mutex
	bodies []map[string]any
}

func (c *adoptionRecorder) JSON(_ context.Context, _, path string, in, _ any, _ int) error {
	if path != "/auth/sessions/adopted" {
		return errors.New("unexpected " + path)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.bodies = append(c.bodies, in.(map[string]any))
	return nil
}

func (c *adoptionRecorder) reports() []map[string]any {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]map[string]any(nil), c.bodies...)
}

func TestClaudeAdoptionReportsOnceAtTheFirstRequestAfterTheSwitch(t *testing.T) {
	s, _, _ := adoptionFixture(t, time.Now().Add(-time.Second))
	pool := &accountpool.Context{Engine: "claude", SessionID: "lease-1", AccountID: 9, BindingGeneration: 4}
	client := &adoptionRecorder{}
	w := &accountpool.AdoptionWatch{Pool: pool, Client: client, Every: 5 * time.Millisecond}
	defer w.Stop()
	w.Arm(context.Background(), 9, 4, accountpool.AdoptedReload, s.seen)
	gateHook(t, s, "PreToolUse")
	time.Sleep(60 * time.Millisecond)
	if got := client.reports(); len(got) != 0 {
		t.Fatalf("reported before a request boundary: %v", got)
	}
	gateHook(t, s, "PostToolBatch")
	deadline := time.Now().Add(5 * time.Second)
	for len(client.reports()) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	gateHook(t, s, "PostToolBatch")
	time.Sleep(60 * time.Millisecond)
	got := client.reports()
	if len(got) != 1 {
		t.Fatalf("reports: %v", got)
	}
	if b := got[0]; b["account_id"] != int64(9) || b["binding_generation"] != int64(4) || b["evidence"] != accountpool.AdoptedReload || b["session_id"] != "lease-1" {
		t.Fatalf("report: %v", b)
	}
}
