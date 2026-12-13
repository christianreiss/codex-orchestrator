package grok

import (
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// engineCore is what Grok brings to the flow it shares with the other
// access-only engine (internal/app/accessonly).
type engineCore struct{}

var core accessonly.Engine = engineCore{}

// AccessCore is Grok's side of the shared access-only flow.
func AccessCore() accessonly.Engine { return core }

func (engineCore) Engine() string       { return config.EngineGrok }
func (engineCore) ResumeArgs() []string { return []string{"--resume"} }

func (engineCore) InstallRefusal() string { return installRefusal }
func (engineCore) AuthRefusal() string    { return authRefusal }

// CommandRefusal refuses install/update/upgrade (whatever their options, e.g.
// `update --version V`), `setup` and `mcp login`: their output would land in
// the discarded private home.
func (engineCore) CommandRefusal(command string, args []string, at int) string {
	switch command {
	case "update", "upgrade", "install":
		return installRefusal
	case "setup":
		return setupRefusal
	case "mcp":
		if grokSubcommand(args, at) == "login" {
			return mcpLoginRefusal
		}
	}
	return ""
}

func fromShared(o accessonly.Options) options {
	return options{choice: o.Choice, quotaChoiceReset: o.QuotaChoiceReset, configPath: o.ConfigPath, skipBoot: o.SkipBoot, concurrent: o.Concurrent,
		debug: o.Debug, ipv4: o.IPv4, minimal: o.Minimal, nativeInvocation: o.NativeInvocation, command: o.Command, args: o.Args}
}
