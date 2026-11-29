package agentbus

import (
	"os"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

// useScopeGate points the gate hook of a managed Claude launch that has no
// gate of its own at the scope's shared gate (accountpool.ScopeGateDir).
// Such a launch holds no lease either: a lease-less launch of cxx
// 0.9.216-0.9.221, whose environment names an empty gate and no session. A
// launch of this version always has its own gate. Without a signed Claude
// config there is no scope to share and the hook stays a no-op.
var useScopeGate = func() {
	if os.Getenv(accountgate.EnvDir) != "" || os.Getenv("CXX_PROVIDER_SESSION_ID") != "" {
		return
	}
	if _, managed := os.LookupEnv(accountgate.EnvDir); !managed {
		// Not a managed launch at all (the wrapper always sets the variable).
		return
	}
	path, err := config.DefaultPathForEngine(config.EngineClaude)
	if err != nil {
		return
	}
	pubkey, _ := signing.PublicKey()
	cfg, err := config.LoadForEngine(path, pubkey, false, config.EngineClaude)
	if err != nil || cfg.Orchestrator.BaseURL == "" {
		return
	}
	authPath, err := claude.AuthPath()
	if err != nil {
		return
	}
	dir := accountpool.ScopeGateDir(authPath, cfg.Orchestrator.BaseURL)
	if _, err := os.Stat(dir); err != nil {
		if os.MkdirAll(dir, 0o700) != nil {
			return
		}
	}
	_ = os.Setenv(accountgate.EnvDir, dir)
}
