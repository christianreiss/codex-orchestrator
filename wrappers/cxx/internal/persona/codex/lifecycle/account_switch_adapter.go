package lifecycle

import (
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
)

// AccountSwitchAdapter is Codex's half of a live account switch. Phase 1 stub:
// it advertises no switch mode, so a Codex launch keeps the launch-time
// selection and accountpool.StartSupervisor runs nothing for it.
//
// Phase 2 implements it as SwitchModeRestart: Codex caches auth.json in
// memory and refuses another account_id on reload, so the adapter restarts
// the wrapper-owned `codex app-server` at an idle point (the --remote TUI
// reconnects and resumes the thread). It acts on urgent directives only
// (SwitchDirective.Urgent); balancing moves wait for the next launch. The
// scope is the shared ~/.codex directory, so a session there that cannot
// restart its backend must keep the scope from advertising the mode.
// Idle: app-server turn state; Flush/Write/Matches: the Codex auth sync and
// codex.AuthGeneration CAS; Done: restart, then the model notice
// (accountpool.SwitchNotice("Codex", ...)).
type AccountSwitchAdapter struct {
	accountpool.NoSwitchAdapter[codex.AuthGeneration]
}

var _ accountpool.SwitchAdapter[codex.AuthGeneration] = AccountSwitchAdapter{}
