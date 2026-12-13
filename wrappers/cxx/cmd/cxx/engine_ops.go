package main

import (
	"context"
	"io"
	"log/slog"

	claudeapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/claude"
	codexapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/codex"
	grokapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/grok"
	kimiapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	claudelifecycle "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/lifecycle"
	codexlifecycle "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/lifecycle"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
)

// engineOps are the per-engine operations of the host commands. The facts
// live in internal/engine; these need the native and app packages, which
// import packages that import internal/engine, so they stay here.
type engineOps struct {
	// version probes the installed native CLI; "" when unknown.
	version func(context.Context) string
	// guard refuses a config issued for another host.
	guard func(*config.Config) error
	// protect secures local credentials before the wrapper is replaced.
	protect func(context.Context, *config.Config, *slog.Logger) error
	// install converges the native CLI on target.
	install func(ctx context.Context, cfg *config.Config, target string, exact bool, logger *slog.Logger) error
	// sync writes managed content without a launch.
	sync func(context.Context, *config.Config, *slog.Logger) error
	// run and runWithChoice are the engine's command entry points.
	run           engineRunner
	runWithChoice func([]string, io.Writer, io.Writer, *quotaadvice.Session) int
}

var hostEngineOps = map[string]engineOps{
	config.EngineCodex: {
		version: func(ctx context.Context) string { return knownNativeVersion(codex.Version(ctx)) },
		guard:   codex.GuardFQDN,
		protect: codexapp.ProtectUpdateAuth,
		install: func(ctx context.Context, cfg *config.Config, target string, exact bool, logger *slog.Logger) error {
			return codex.EnsureCodexBackground(ctx, cfg, target, exact, logger)
		},
		sync: func(ctx context.Context, cfg *config.Config, logger *slog.Logger) error {
			_, err := codexlifecycle.Run(ctx, codexlifecycle.Options{Config: cfg, SyncOnly: true, SkipBoot: true, Headless: true, Logger: logger, WrapperVersion: Version})
			return err
		},
		run:           codexapp.Run,
		runWithChoice: codexapp.RunWithChoice,
	},
	config.EngineClaude: {
		version: func(ctx context.Context) string { return knownNativeVersion(claude.Version(ctx)) },
		guard:   claude.GuardFQDN,
		protect: claudeapp.ProtectUpdateAuth,
		install: func(ctx context.Context, _ *config.Config, target string, exact bool, logger *slog.Logger) error {
			return claude.EnsureClaudeBackground(ctx, target, exact, logger)
		},
		sync: func(ctx context.Context, cfg *config.Config, logger *slog.Logger) error {
			_, err := claudelifecycle.Run(ctx, claudelifecycle.Options{Config: cfg, SyncOnly: true, SkipBoot: true, Headless: true, Logger: logger, WrapperVersion: Version})
			return err
		},
		run:           claudeapp.Run,
		runWithChoice: claudeapp.RunWithChoice,
	},
	config.EngineGrok: {
		version: func(ctx context.Context) string {
			path, err := grok.FindCLI()
			if err != nil {
				return ""
			}
			version, _ := grok.ProbeVersion(ctx, path)
			return version
		},
		guard:   grok.GuardFQDN,
		protect: accessOnlyCredentials,
		install: func(ctx context.Context, _ *config.Config, target string, exact bool, _ *slog.Logger) error {
			current := ""
			if path, err := grok.FindCLI(); err == nil {
				current, _ = grok.ProbeVersion(ctx, path)
			}
			if !exact && current != "" && current != target && !codex.SemverGT(target, current) {
				return nil
			}
			_, err := grok.Install(ctx, target)
			return err
		},
		sync:          grokapp.SyncForUpdate,
		run:           grokapp.Run,
		runWithChoice: grokapp.RunWithChoice,
	},
	config.EngineKimi: {
		version: func(ctx context.Context) string {
			path, err := kimi.FindCLI()
			if err != nil {
				return ""
			}
			version, _ := kimi.ProbeVersion(ctx, path)
			return version
		},
		guard:   kimi.GuardFQDN,
		protect: accessOnlyCredentials,
		install: func(ctx context.Context, _ *config.Config, target string, exact bool, _ *slog.Logger) error {
			current := ""
			if path, err := kimi.FindCLI(); err == nil {
				current, _ = kimi.ProbeVersion(ctx, path)
			}
			if !exact && current != "" && !codex.SemverGT(target, current) {
				return nil
			}
			_, err := kimi.Install(ctx, target)
			return err
		},
		sync:          kimiapp.SyncForUpdate,
		run:           kimiapp.Run,
		runWithChoice: kimiapp.RunWithChoice,
	},
}

// accessOnlyCredentials is the protect step of Grok and Kimi: hosts hold
// only an access projection the server renews, so nothing local can be lost.
func accessOnlyCredentials(context.Context, *config.Config, *slog.Logger) error { return nil }
