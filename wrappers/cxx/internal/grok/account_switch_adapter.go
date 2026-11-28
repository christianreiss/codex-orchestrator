package grok

import "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"

// SwitchAdapter is Grok's half of a live account switch; the generation is
// the access-token digest of the projection in the launch's private home.
// Phase 1 stub: it advertises no switch mode, so a Grok launch keeps the
// launch-time selection and accountpool.StartSupervisor runs nothing for it.
//
// Phase 2 implements it as SwitchModeLive for leader launches only (headless
// and --no-leader runs switch at the next launch): the private leader
// watches $GROK_HOME/auth.json and hot-swaps the credential, so Write puts
// the target account's access-only projection (never a refresh token; the
// server is the single refresher) into the launch's private home at an
// all-idle boundary, Done confirms the swap over the leader ACP socket and
// re-binds the auth watcher. Switch only to an equal-or-higher plan when
// plans are known.
type SwitchAdapter struct {
	accountpool.NoSwitchAdapter[string]
}

var _ accountpool.SwitchAdapter[string] = SwitchAdapter{}
