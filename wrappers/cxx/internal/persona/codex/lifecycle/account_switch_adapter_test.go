package lifecycle

import (
	"context"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
)

func TestAccountSwitchAdapterAdvertisesNoModeYet(t *testing.T) {
	a := AccountSwitchAdapter{}
	if modes := a.SwitchModes(); len(modes) != 0 {
		t.Fatalf("stub advertises %v; live switching is phase 2", modes)
	}
	stop := accountpool.StartSupervisor(context.Background(), &accountpool.Context{}, a, nil)
	stop()
	stop()
}
