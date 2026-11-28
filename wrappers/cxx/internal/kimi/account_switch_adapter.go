package kimi

import "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"

// SwitchAdapter is Kimi Code's half of a live account switch; the generation
// is the access-token digest of the projection in the launch's private
// KIMI_CODE_HOME. Phase 1 stub: it advertises no switch mode, so a Kimi
// launch keeps the launch-time selection and accountpool.StartSupervisor
// runs nothing for it.
//
// Phase 2 implements it as SwitchModeRestart: X-Msh-Device-Id, region and
// base_url are fixed at process start, so the adapter restarts kimi-code
// with `-S <session>` at an idle turn (urgent directives only). Only between
// two accounts that share a device id may it advertise SwitchModeLive and
// rewrite the access-only projection in place (kimi-code re-reads it on
// every request). Never pre-seed a shared device id. Kimi cannot inject a
// prompt while idle, so Done shows a notice instead of continuing a turn.
type SwitchAdapter struct {
	accountpool.NoSwitchAdapter[string]
}

var _ accountpool.SwitchAdapter[string] = SwitchAdapter{}
