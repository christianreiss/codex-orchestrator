package kimi

import (
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// engineCore is what Kimi brings to the flow it shares with the other
// access-only engine (internal/app/accessonly).
type engineCore struct{}

var core accessonly.Engine = engineCore{}

// AccessCore is Kimi's side of the shared access-only flow.
func AccessCore() accessonly.Engine { return core }

func (engineCore) Engine() string       { return config.EngineKimi }
func (engineCore) ResumeArgs() []string { return []string{"-S"} }

func (engineCore) InstallRefusal() string { return installRefusal }
func (engineCore) AuthRefusal() string    { return authRefusal }

// CommandRefusal refuses a native update: managed updates stay with the wrapper.
func (engineCore) CommandRefusal(command string, _ []string, _ int) string {
	if command == "update" || command == "upgrade" {
		return installRefusal
	}
	return ""
}

func fromShared(o accessonly.Options) options {
	return options{choice: o.Choice, quotaChoiceReset: o.QuotaChoiceReset, configPath: o.ConfigPath, skipBoot: o.SkipBoot, concurrent: o.Concurrent,
		debug: o.Debug, ipv4: o.IPv4, minimal: o.Minimal, nativeInvocation: o.NativeInvocation, command: o.Command, args: o.Args}
}
