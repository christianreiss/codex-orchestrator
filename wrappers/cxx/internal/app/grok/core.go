package grok

import (
	"context"
	"io"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/skillstore"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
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

func (engineCore) Wrapper() string                    { return "cgx" }
func (engineCore) Label() string                      { return "Grok" }
func (engineCore) Home() (string, error)              { return native.Home() }
func (engineCore) StateDir() (string, error)          { return native.StateDir() }
func (engineCore) SweepPrivateDirectories() error     { return native.SweepPrivateDirectories() }
func (engineCore) ClearPendingLogin() error           { return clearPendingLogin() }
func (engineCore) StripManagedContent(h string) error { return stripManagedContent(h) }
func (engineCore) TryAcquireMaintenance(home string) (*ipc.Lock, error) {
	return native.TryAcquireMaintenance(home)
}
func (engineCore) RemoveInstalledCopies(ctx context.Context) error {
	return native.RemoveInstalledCopies(ctx)
}

func (engineCore) WrapperVersion() string    { return Version }
func (engineCore) RestartedEnv() string      { return wrapperRestartedEnv }
func (engineCore) BinaryEnv() string         { return "CGX_GROK_BIN" }
func (engineCore) Prune() error              { return native.Prune() }
func (engineCore) FindCLI() (string, error)  { return native.FindCLI() }
func (engineCore) EnsureShellAliases() error { return native.EnsureShellAliases() }
func (engineCore) ProbeVersion(ctx context.Context, path string) (string, error) {
	return native.ProbeVersion(ctx, path)
}
func (engineCore) CoerceVersionToMinimum(version string) string {
	return native.CoerceVersionToMinimum(version)
}
func (engineCore) SyncManaged(ctx context.Context, cfg *config.Config, client *orchestrator.Client, concurrent ...bool) error {
	return syncManaged(ctx, cfg, client, concurrent...)
}

// InstallWanted also reinstalls the current target while libc selection is
// enabled for Grok, so a host can move between glibc and musl builds; an
// explicit update forces that selection.
func (engineCore) InstallWanted(before, target string) bool {
	return before != target || libcselect.EngineEnabled("grok")
}
func (engineCore) Install(ctx context.Context, target string, force bool) (string, error) {
	if force {
		ctx = libcselect.Force(ctx)
	}
	return native.Install(ctx, target)
}

// SyncFailure names the failed step in the returned error.
func (engineCore) SyncFailure(_ string, err error, _ io.Writer) error {
	return operatorerror.InStep("Configuration sync", err)
}

func (engineCore) Skills() (skillstore.Store, error) { return native.Skills() }
func (engineCore) AtomicWrite(path string, raw []byte, mode os.FileMode) error {
	return native.AtomicWrite(path, raw, mode)
}
func (engineCore) SyncConfig(home string, body []byte, owned []string) error {
	return native.SyncConfig(home, body, owned)
}
func (engineCore) NativeSkills(bundle *orchestrator.BundleResponse) []skillstore.Item {
	return bundle.GrokSkills
}

// InstructionsOnDisk compares the whole file: Grok's memory reminder lives in
// its own memory files, not in AGENTS.md.
func (engineCore) InstructionsOnDisk(path string, _ bool) (string, []byte) {
	return documentDigest(path), nil
}

func (engineCore) PollApproval(ctx context.Context, checker terminalui.AuthChecker, every time.Duration, minimal bool) (bool, error) {
	return pollApproval(ctx, checker, every, minimal)
}
func (engineCore) RequestMaintenanceNow(engine, configPath string) error {
	return requestMaintenanceNow(engine, configPath)
}

func fromShared(o accessonly.Options) options {
	return options{choice: o.Choice, quotaChoiceReset: o.QuotaChoiceReset, configPath: o.ConfigPath, skipBoot: o.SkipBoot, concurrent: o.Concurrent,
		debug: o.Debug, ipv4: o.IPv4, minimal: o.Minimal, nativeInvocation: o.NativeInvocation, command: o.Command, args: o.Args}
}
