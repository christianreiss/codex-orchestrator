package kimi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/skillstore"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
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

func (engineCore) Wrapper() string                    { return "ckx" }
func (engineCore) Label() string                      { return "Kimi" }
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
func (engineCore) BinaryEnv() string         { return "CKX_KIMI_BIN" }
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

func (engineCore) InstallWanted(before, target string) bool { return before != target }
func (engineCore) Install(ctx context.Context, target string, _ bool) (string, error) {
	return native.Install(ctx, target)
}

// SyncFailure prints the failure and returns it unchanged (Grok instead names
// the step in the error; the two differ by history, not by design).
func (engineCore) SyncFailure(step string, err error, stderr io.Writer) error {
	fmt.Fprintln(stderr, "ckx "+step+": managed content sync failed:", err)
	return err
}

func (engineCore) Skills() (skillstore.Store, error) { return native.Skills() }
func (engineCore) AtomicWrite(path string, raw []byte, mode os.FileMode) error {
	return native.AtomicWrite(path, raw, mode)
}
func (engineCore) SyncConfig(home string, body []byte, owned []string) error {
	return native.SyncConfig(home, body, owned)
}
func (engineCore) NativeSkills(bundle *orchestrator.BundleResponse) []skillstore.Item {
	return bundle.KimiSkills
}

// InstructionsOnDisk: an enabled memory reminder is a separately owned prefix
// of this same file. Compare the instructions without it, as doctor does,
// keep the existing reminder when the instructions change, and let memory
// routing alone settle the reminder.
func (engineCore) InstructionsOnDisk(path string, reminderEnabled bool) (string, []byte) {
	onDisk := documentDigest(path)
	var reminder []byte
	if reminderEnabled {
		if raw, err := os.ReadFile(path); err == nil {
			instructions := withoutMemoryReminder(raw)
			reminder = raw[:len(raw)-len(instructions)]
			stripped := sha256.Sum256(instructions)
			onDisk = hex.EncodeToString(stripped[:])
		}
	}
	return onDisk, reminder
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
