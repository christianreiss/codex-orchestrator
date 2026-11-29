package lifecycle

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
)

type armRecorder struct{ paths []string }

func (a *armRecorder) JSON(_ context.Context, _ string, path string, in, out any, _ int) error {
	a.paths = append(a.paths, path)
	return nil
}

// A Codex receiver launch whose app-server never attached (no portal broker,
// or it failed to start) states no restart mode: nothing could execute it.
func TestCodexLeaseStatesRestartOnlyOnceTheBackendAttached(t *testing.T) {
	old := accountpool.ArmPollEvery
	accountpool.ArmPollEvery = time.Millisecond
	defer func() { accountpool.ArmPollEvery = old }()
	pool := accountpool.Load("codex", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	pool.AccountID, pool.SessionID, pool.SwitchModes = 3, "session-0123456789", []string{accountpool.SwitchModeRestart}
	client := &armRecorder{}
	backend := &codex.ReceiverBackend{}
	stop := accountpool.ArmWhenReady(context.Background(), pool, client, pool.SwitchModes, backend.Attached, 20*time.Millisecond)
	time.Sleep(40 * time.Millisecond)
	stop()
	if len(client.paths) != 0 || len(pool.StatedModes()) != 0 {
		t.Fatalf("an unattached backend got restart stated: %v", client.paths)
	}
}
