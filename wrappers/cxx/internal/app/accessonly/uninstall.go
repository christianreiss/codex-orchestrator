package accessonly

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	shareduninstall "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/uninstall"
)

// UninstallCore is what uninstall needs from an engine.
type UninstallCore interface {
	ParseCore
	// Wrapper is the alias ("cgx"); Label the engine's display name.
	Wrapper() string
	Label() string
	Home() (string, error)
	StateDir() (string, error)
	TryAcquireMaintenance(home string) (*ipc.Lock, error)
	SweepPrivateDirectories() error
	ClearPendingLogin() error
	StripManagedContent(home string) error
	RemoveInstalledCopies(ctx context.Context) error
}

// Uninstall removes the engine's managed state while preserving native
// history and unwrapped credentials; shared cxx artifacts go only when the
// server confirms no engine remains.
func Uninstall(ctx context.Context, core UninstallCore, client *orchestrator.Client, stdout, stderr io.Writer) error {
	engine, wrapper, label := core.Engine(), core.Wrapper(), core.Label()
	home, err := core.Home()
	if err != nil {
		return err
	}
	guard, err := core.TryAcquireMaintenance(home)
	if err != nil {
		if errors.Is(err, ipc.ErrHeld) {
			return errors.New("uninstall refused: another " + wrapper + " process is using this " + label + " home")
		}
		return err
	}
	defer guard.Release()
	// Shared aliases, cxx and cron belong to every user of the host. Refuse a
	// multi-user host unless this process can act for all of them, failing
	// closed when the registry cannot be asked (cdx/clx semantics).
	others, othersErr := OtherHostUsers(ctx, client)
	if othersErr != nil || len(others) > 0 {
		reason := fmt.Sprintf("host has registered users besides this one (%v)", others)
		if othersErr != nil {
			reason = "the multi-user safety check could not run"
		}
		if os.Geteuid() != 0 && exec.CommandContext(ctx, "sudo", "-n", "true").Run() != nil {
			fmt.Fprintf(stderr, "%s uninstall refused: %s, but the process is not root and `sudo -n true` is unavailable.\n", wrapper, reason)
			return errors.New("uninstall refused: multi-user host without root/sudo")
		}
	}
	// The server decides whether shared cxx artifacts may go. Local engine state
	// is removed even when that call fails; shared artifacts are then kept.
	result := shareduninstall.ServerResult{}
	var raw json.RawMessage
	if err := client.JSON(ctx, http.MethodDelete, "/auth?engine="+engine, nil, &raw, 0); err != nil {
		terminalui.Say(stderr, wrapper, terminalui.ToneWarn, "uninstall", "server-side delete failed (best-effort): "+err.Error())
	} else if decoded, err := shareduninstall.DecodeServerResult(strings.NewReader(string(raw))); err != nil {
		terminalui.Say(stderr, wrapper, terminalui.ToneWarn, "uninstall", "shared artifacts preserved; delete response was not authoritative: "+err.Error())
	} else {
		result = decoded
		terminalui.Say(stdout, wrapper, terminalui.ToneOK, "uninstall", "server-side delete confirmed")
	}
	// Cancellation must stop the destructive phase, unlike an ordinary server
	// failure for which local uninstall remains best-effort.
	if err := ctx.Err(); err != nil {
		return err
	}
	var errs error
	step := func(what string, err error) {
		if err != nil {
			errs = errors.Join(errs, fmt.Errorf("%s: %w", what, err))
			terminalui.Say(stderr, wrapper, terminalui.ToneFail, "uninstall", what+": "+err.Error())
			return
		}
		terminalui.Say(stdout, wrapper, terminalui.ToneOK, "uninstall", what)
	}
	step("removed abandoned private runtimes", core.SweepPrivateDirectories())
	step("removed pending login", core.ClearPendingLogin())
	records := []string{engine + "-bin"}
	contentErr := errors.Join(core.StripManagedContent(home), managedfile.RemoveIfEmpty(filepath.Join(home, "config.toml")), managedfile.RemoveSidecars(home))
	step("removed fleet skills, instructions, settings and memory reminder", contentErr)
	if contentErr == nil {
		// Otherwise a later install needs the record to finish the cleanup.
		records = append(records, "managed-keys.json")
	}
	state, err := core.StateDir()
	if err != nil {
		return errors.Join(errs, err)
	}
	for _, name := range records {
		if err := os.Remove(filepath.Join(state, name)); err != nil && !os.IsNotExist(err) {
			errs = errors.Join(errs, err)
		}
	}
	step("removed signed "+wrapper+" config", fleetconfig.Remove(ctx, engine))
	step("removed private "+label+" installs", core.RemoveInstalledCopies(ctx))
	exe, err := os.Executable()
	if err != nil {
		return errors.Join(errs, err)
	}
	switch {
	case !result.Confirmed:
		terminalui.Say(stderr, wrapper, terminalui.ToneWarn, "uninstall", "shared cxx aliases and cron preserved because remaining engines were not confirmed")
	default:
		if err := shareduninstall.Apply(ctx, result, engine, exe); err != nil {
			step("shared cxx cleanup", err)
		} else if len(result.RemainingEngines) == 0 {
			terminalui.Say(stdout, wrapper, terminalui.ToneOK, "uninstall", "removed last-engine cxx aliases, binary, and managed cron")
		} else {
			terminalui.Say(stdout, wrapper, terminalui.ToneOK, "uninstall", "removed "+wrapper+" alias; shared cxx and cron retained")
		}
	}
	return errs
}

// OtherHostUsers asks the orchestrator which other accounts on this host run
// fleet wrappers. The call also records the current user, as cdx/clx do.
func OtherHostUsers(ctx context.Context, client *orchestrator.Client) ([]string, error) {
	username := os.Getenv("USER")
	if current, err := user.Current(); err == nil && current.Username != "" {
		username = current.Username
	}
	hostname, _ := os.Hostname()
	type hostUser struct {
		Username string `json:"username"`
	}
	var resp struct {
		Users []hostUser `json:"users"`
		Data  struct {
			Users []hostUser `json:"users"`
		} `json:"data"`
	}
	if err := client.JSON(ctx, http.MethodPost, "/host/users", map[string]any{"username": username, "hostname": hostname}, &resp, 0); err != nil {
		return nil, err
	}
	users := resp.Users
	if len(users) == 0 {
		users = resp.Data.Users
	}
	seen := map[string]bool{username: true}
	out := []string{}
	for _, u := range users {
		if u.Username != "" && !seen[u.Username] {
			seen[u.Username] = true
			out = append(out, u.Username)
		}
	}
	return out, nil
}
