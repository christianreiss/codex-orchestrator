package grok

import (
	"context"
	"io"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// accountsSpec is `cgx accounts [list|add|use]`, Claude's grammar for the
// Grok pool. Every interactive launch is its own scope (its private home),
// so `use` asks for the switch of each running launch; `add` runs the same
// isolated device login as `cgx login` and enrolls it.
func accountsSpec(cfg *config.Config, client *orchestrator.Client) accountscli.Spec {
	return accountscli.Spec{
		Engine:  config.EngineGrok,
		Prefix:  "cgx",
		Product: "Grok",
		Secure:  cfg.Host.Secure,
		Client: func() (accountpool.Client, *accountpool.Context, error) {
			return client, client.Pool, nil
		},
		Add: func(ctx context.Context, args []string, stdout, stderr io.Writer) (*accountscli.EnrollResult, int, error) {
			return enrollLogin(ctx, cfg, client, args, stdout, stderr)
		},
		EachSession: true,
	}
}
