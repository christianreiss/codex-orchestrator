package kimi

import (
	"context"
	"io"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// accountsSpec is `ckx accounts [list|add|use]`, Claude's grammar for the
// Kimi pool. The scope is the base Kimi home every launch leases for;
// `add` runs the same isolated device login as `ckx login` and enrolls it.
func accountsSpec(cfg *config.Config, client *orchestrator.Client) accountscli.Spec {
	return accountscli.Spec{
		Engine:  config.EngineKimi,
		Prefix:  "ckx",
		Product: "Kimi",
		Secure:  cfg.Host.Secure,
		Client: func() (accountpool.Client, *accountpool.Context, error) {
			return client, client.Pool, nil
		},
		Add: func(ctx context.Context, args []string, stdout, stderr io.Writer) (*accountscli.EnrollResult, int, error) {
			return enrollLogin(ctx, cfg, client, args, stdout, stderr)
		},
	}
}
