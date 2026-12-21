// Package uninstall removes the clx wrapper, its config, and ~/.claude state.
//
// Engine-aware contract (clx → claude):
//
//  1. POST /host/users so the server tells us which other usernames are
//     registered on this host. Used to refuse destructive cleanup on
//     multi-user hosts when the current process has neither root nor
//     passwordless sudo.
//  2. Best-effort DELETE /auth?force=1&engine=claude — server-side
//     de-registration.
//  3. Remove the login and the fleet's content in ~/.claude and ~/.claude.json
//     (instructions, owned settings, MCP entry, skills, memory reminder), the clx-native tree (~/.clx/), wrapper config
//     (~/.config/codex-orchestrator/clx.json{,.sig}), and the npm-global
//     @anthropic-ai/claude-code package when detected.
//  4. Drop the managed cron entry via cron.Remove.
//
// Every removed target prints one line on stdout. Missing paths are silent.
package uninstall

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claudekeychain"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/housekeeping"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/managedfile"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/lifecycle"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	shareduninstall "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/uninstall"
)

// collectionDirs maps the on-disk manifest name to the ~/.claude subdir holding
// fleet-written collection files (kept in lock-step with lifecycle/collections.go).
var collectionDirs = map[string]string{"agents": "agents", "commands": "commands", "output-styles": "output-styles"}

const probeTimeout = 5 * time.Second

// Indirected so privilege-gate tests never probe the host's real sudo policy.
var (
	effectiveUID = os.Geteuid
	sudoProbe    = sudoWorksNonInteractively
)

// removeFleetCollections deletes only the collection files the fleet wrote, per
// the manifests under ~/.clx/state/collections/. Must run BEFORE ~/.clx is
// removed (that drops the manifests). User-authored files are never touched.
func removeFleetCollections(home string, stdout, stderr io.Writer) {
	for manName, sub := range collectionDirs {
		manPath := filepath.Join(home, ".clx", "state", "collections", manName+".json")
		raw, err := os.ReadFile(manPath)
		if err != nil {
			continue
		}
		var man struct {
			Items map[string]struct {
				Filename string `json:"filename"`
			} `json:"items"`
		}
		if err := json.Unmarshal(raw, &man); err != nil {
			continue
		}
		for _, rec := range man.Items {
			if rec.Filename == "" || rec.Filename == "." || rec.Filename == ".." || rec.Filename != filepath.Base(rec.Filename) {
				continue
			}
			_ = removeReport(stdout, stderr, filepath.Join(home, ".claude", sub, rec.Filename))
		}
	}
}

// removeFleetSkills deletes the fleet-written skill directories per the
// ~/.clx/state/collections/skills.json manifest. Each skill is a directory
// (skills/<slug>/SKILL.md), so we RemoveAll the slug dir. User-authored skill
// dirs (never in our manifest) are untouched. Must run BEFORE ~/.clx is removed.
func removeFleetSkills(home string, stdout, stderr io.Writer) {
	manPath := filepath.Join(home, ".clx", "state", "collections", "skills.json")
	raw, err := os.ReadFile(manPath)
	if err != nil {
		return
	}
	var man struct {
		Items map[string]struct {
			Filename string `json:"filename"`
		} `json:"items"`
	}
	if err := json.Unmarshal(raw, &man); err != nil {
		return
	}
	for _, rec := range man.Items {
		sub := filepath.Dir(rec.Filename)
		if sub == "." || sub == "" || sub == ".." || sub != filepath.Base(sub) {
			continue
		}
		d := filepath.Join(home, ".claude", "skills", sub)
		if err := os.RemoveAll(d); err != nil && !errors.Is(err, os.ErrNotExist) {
			ui.Say(stderr, "clx", ui.ToneFail, ui.TopicUninstall, "remove "+d+": "+err.Error())
			continue
		}
		ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed "+fmt.Sprint(d))
	}
}

type hostUsersResponse struct {
	Users []hostUser `json:"users"`
	Data  struct {
		Users []hostUser `json:"users"`
	} `json:"data"`
}

type hostUser struct {
	Username string `json:"username"`
	Hostname string `json:"hostname"`
}

func (r *hostUsersResponse) merged() []hostUser {
	if len(r.Users) > 0 {
		return r.Users
	}
	return r.Data.Users
}

func Run(ctx context.Context, cfg *config.Config, stdout, stderr io.Writer) error {
	maintenance, err := claude.AcquireAuthMaintenance()
	if err != nil {
		return fmt.Errorf("uninstall: acquire exclusive auth maintenance lease: %w", err)
	}
	// The lease files go only once local cleanup ran; a refused uninstall
	// leaves the host as it found it.
	removeLeases := false
	defer func() {
		if !removeLeases {
			_ = maintenance.Close()
			return
		}
		if err := maintenance.CloseAndRemove(); err != nil {
			ui.Say(stderr, "clx", ui.ToneWarn, ui.TopicUninstall, "clx lock files stay in ~/.claude: "+err.Error())
		}
	}()

	client, clientErr := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
	})

	currentUsername := currentUser()
	if clientErr != nil {
		if err := requireRootOrSudo(ctx, stderr, "the multi-user safety check could not run (orchestrator client init failed)"); err != nil {
			return err
		}
	} else {
		others, lookupErr := otherUsersOrErr(ctx, client, currentUsername)
		if lookupErr != nil {
			if err := requireRootOrSudo(ctx, stderr, "the multi-user safety check could not run (host lookup failed)"); err != nil {
				return err
			}
		} else if len(others) > 0 {
			if err := ensureCanDestructivelyTouchOtherUsers(ctx, stderr, others); err != nil {
				return err
			}
		}
	}

	serverResult := shareduninstall.ServerResult{}
	if clientErr == nil {
		req, _ := http.NewRequestWithContext(ctx, http.MethodDelete, cfg.Orchestrator.BaseURL+"/auth?force=1&engine=claude", nil)
		resp, derr := client.Do(ctx, req, 0)
		if derr != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "uninstall", "server-side delete failed (best-effort): "+fmt.Sprint(derr))
		} else if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			decoded, decodeErr := shareduninstall.DecodeServerResult(resp.Body)
			_ = resp.Body.Close()
			ui.Sayf(stdout, "clx", ui.ToneOK, "uninstall", "server-side delete -> HTTP %d", resp.StatusCode)
			if decodeErr != nil {
				ui.Say(stderr, "clx", ui.ToneFail, "uninstall", "shared artifacts preserved; delete response was not authoritative: "+fmt.Sprint(decodeErr))
			} else {
				serverResult = decoded
			}
		} else {
			_ = resp.Body.Close()
			ui.Sayf(stderr, "clx", ui.ToneWarn, "uninstall", "shared artifacts preserved; server-side delete -> HTTP %d", resp.StatusCode)
		}
	} else {
		ui.Say(stderr, "clx", ui.ToneFail, "uninstall", "server-side delete skipped (best-effort): "+fmt.Sprint(clientErr))
	}

	// Cancellation must stop the destructive phase, unlike an ordinary server
	// failure for which local uninstall remains best-effort.
	if err := ctx.Err(); err != nil {
		return err
	}

	home, homeErr := os.UserHomeDir()
	if homeErr != nil {
		return fmt.Errorf("uninstall: cannot resolve home directory: %w", homeErr)
	}
	localCleanupErr := removeLocalState(home, stdout, stderr)
	removeLeases = true

	if npmGlobalHas(ctx, "@anthropic-ai/claude-code") {
		cmd := exec.CommandContext(ctx, "npm", "uninstall", "-g", "@anthropic-ai/claude-code")
		if err := cmd.Run(); err != nil {
			ui.Say(stderr, "clx", ui.ToneFail, "uninstall", "npm uninstall -g @anthropic-ai/claude-code: "+fmt.Sprint(err))
		} else {
			ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed npm-global @anthropic-ai/claude-code")
		}
	}

	exe, exeErr := os.Executable()
	var sharedErr error
	if exeErr != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "uninstall", "shared artifacts preserved; resolve cxx: "+fmt.Sprint(exeErr))
	} else if !serverResult.Confirmed {
		ui.Say(stderr, "clx", ui.ToneWarn, "uninstall", "shared cxx aliases and cron preserved because remaining engines were not confirmed")
	} else if sharedErr = shareduninstall.Apply(ctx, serverResult, config.EngineClaude, exe); sharedErr != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "uninstall", "shared cxx cleanup: "+fmt.Sprint(sharedErr))
	} else if len(serverResult.RemainingEngines) == 0 {
		ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed last-engine cxx aliases, binary, and managed cron")
	} else {
		ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed clx alias; shared cxx and cron retained")
	}

	return errors.Join(localCleanupErr, sharedErr)
}

func removeLocalState(home string, stdout, stderr io.Writer) error {
	claudeHome := filepath.Join(home, ".claude")
	// No housekeeping run follows: sessions an interrupted one set aside go back.
	contentErr := errors.Join(housekeeping.RestoreAside(context.Background(), claudeHome), lifecycle.RemoveManagedContent(slog.New(slog.DiscardHandler)), managedfile.RemoveSidecars(claudeHome))
	if contentErr != nil {
		ui.Say(stderr, "clx", ui.ToneFail, ui.TopicUninstall, "fleet content was left in "+claudeHome+" or ~/.claude.json: "+contentErr.Error())
	} else {
		ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed fleet content from "+claudeHome)
	}
	cleanupErr := contentErr
	targets := []string{
		filepath.Join(claudeHome, ".credentials.json"),
		filepath.Join(home, ".config", "codex-orchestrator", "clx.json"),
		filepath.Join(home, ".config", "codex-orchestrator", "clx.json.sig"),
	}
	for _, p := range targets {
		cleanupErr = errors.Join(cleanupErr, removeReport(stdout, stderr, p))
	}

	// Remove fleet-written collection files (subagents/commands/output-styles)
	// before dropping ~/.clx, which holds the manifests that locate them.
	removeFleetCollections(home, stdout, stderr)
	removeFleetSkills(home, stdout, stderr)

	// Drop the entire clx-native tree (auth/, config/, cache). This also takes
	// state/claude-bin, the pointer that selects the private engine prefix, so
	// the version store below would otherwise be unreachable gigabytes.
	trees := []string{
		filepath.Join(home, ".clx"),
		filepath.Join(home, ".cxx", "engines", "claude"),
		claudekeychain.Dir(home),
	}
	if contentErr != nil {
		// The records in ~/.clx/state name what is still ours. A later install
		// needs them to finish the cleanup. claude-bin points into the engine
		// store deleted here.
		trees = append(trees[1:], filepath.Join(home, ".clx", "state", "claude-bin"))
		entries, _ := os.ReadDir(filepath.Join(home, ".clx"))
		for _, entry := range entries {
			if entry.Name() != "state" {
				trees = append(trees, filepath.Join(home, ".clx", entry.Name()))
			}
		}
	}
	for _, dir := range trees {
		cleanupErr = errors.Join(cleanupErr, removeTreeReport(stdout, stderr, dir))
	}
	// macOS: a login written to the Keychain before the stand-in existed, or
	// by a Claude started outside clx, must not survive the uninstall.
	if err := removeKeychainLogin(context.Background()); err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "uninstall", err.Error())
		cleanupErr = errors.Join(cleanupErr, err)
	}
	removeChannelPolicy(stdout, stderr)
	if err := agentportal.RemoveInlinePluginRecord(home); err != nil {
		ui.Say(stderr, "clx", ui.ToneWarn, ui.TopicUninstall, "the cxx-receiver record stays in Claude Code's plugin registry: "+err.Error())
	}
	return cleanupErr
}

// removeChannelPolicy takes away the drop-in that approves the fleet channel.
// It lies outside the home directory and may need root, so a failure is named
// with the command that finishes the job and never fails the uninstall. All
// users of the host share the file; the next clx launch of another one writes
// it again.
func removeChannelPolicy(stdout, stderr io.Writer) {
	path := agentportal.ChannelPolicyPath()
	if _, err := os.Lstat(path); errors.Is(err, os.ErrNotExist) {
		return
	}
	if err := agentportal.RemoveChannelPolicy(); err != nil {
		command := `sudo rm -f -- "` + path + `"`
		if runtime.GOOS == "windows" {
			command = `del "` + path + `" (as administrator)`
		}
		ui.Say(stderr, "clx", ui.ToneWarn, ui.TopicUninstall, err.Error()+"; remove it with: "+command)
		return
	}
	ui.Say(stdout, "clx", ui.ToneOK, ui.TopicUninstall, "removed "+path)
}

// removeKeychainLogin deletes Claude Code's macOS Keychain credential items
// (a no-op off darwin). Tests replace it.
var removeKeychainLogin = claudekeychain.RemoveCredentialItems

// removeTreeReport deletes a managed directory and reports what it did, in the
// same shape as removeReport does for single files.
func removeTreeReport(stdout, stderr io.Writer, dir string) error {
	if _, err := os.Stat(dir); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("inspect %s: %w", dir, err)
	}
	if err := os.RemoveAll(dir); err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, ui.TopicUninstall, "remove "+dir+": "+err.Error())
		return fmt.Errorf("remove %s: %w", dir, err)
	}
	ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed "+fmt.Sprint(dir))
	return nil
}

func otherUsersOrErr(ctx context.Context, client *orchestrator.Client, currentUsername string) ([]string, error) {
	hostname, _ := os.Hostname()
	body := map[string]any{
		"username": currentUsername,
		"hostname": hostname,
	}
	var resp hostUsersResponse
	if err := client.JSON(ctx, http.MethodPost, "/host/users", body, &resp, 0); err != nil {
		return nil, err
	}
	seen := map[string]struct{}{}
	out := []string{}
	for _, u := range resp.merged() {
		name := u.Username
		if name == "" || name == currentUsername {
			continue
		}
		if _, dup := seen[name]; dup {
			continue
		}
		seen[name] = struct{}{}
		out = append(out, name)
	}
	return out, nil
}

func ensureCanDestructivelyTouchOtherUsers(ctx context.Context, stderr io.Writer, others []string) error {
	return requireRootOrSudo(ctx, stderr, fmt.Sprintf("host has registered users besides this one (%v)", others))
}

func requireRootOrSudo(ctx context.Context, stderr io.Writer, reason string) error {
	if effectiveUID() == 0 {
		return nil
	}
	if sudoProbe(ctx) {
		return nil
	}
	fmt.Fprintf(stderr,
		"clx --uninstall refused: %s "+
			"but the process is not root and `sudo -n true` is unavailable.\n"+
			"Rerun as root or with passwordless sudo so the cleanup can touch every user's state.\n",
		reason)
	return errors.New("uninstall refused: multi-user host without root/sudo")
}

func sudoWorksNonInteractively(ctx context.Context) bool {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sudo", "-n", "true")
	return cmd.Run() == nil
}

func currentUser() string {
	if u, err := user.Current(); err == nil && u.Username != "" {
		return u.Username
	}
	return os.Getenv("USER")
}

func npmGlobalHas(ctx context.Context, pkg string) bool {
	if _, err := exec.LookPath("npm"); err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "npm", "ls", "-g", "--depth=0", pkg)
	return cmd.Run() == nil
}

func removeReport(stdout, stderr io.Writer, p string) error {
	err := os.Remove(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		ui.Say(stderr, "clx", ui.ToneFail, ui.TopicUninstall, "remove "+p+": "+err.Error())
		return fmt.Errorf("remove %s: %w", p, err)
	}
	ui.Say(stdout, "clx", ui.ToneOK, "uninstall", "removed "+fmt.Sprint(p))
	return nil
}
