package claudeapp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
)

const accountsUsage = `Usage:
  clx accounts [list] [--json]   Show the account pool, policy and this scope's binding
  clx accounts add [args...]     Sign in another Claude account through an isolated login
  clx accounts use <id|auto>     Switch running sessions of this scope within seconds (at their next request), else choose the next launch's account
`

// enrollStaleAfter bounds how long an abandoned enrollment directory (a
// killed `clx accounts add`) may keep credentials on disk.
const enrollStaleAfter = time.Hour

// accountsView is GET /auth/accounts (shared with status and doctor).
type accountsView = poolview.View

func cmdAccounts(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) int {
	op := "list"
	if len(args) > 0 {
		op, args = args[0], args[1:]
	}
	switch op {
	case "-h", "--help", "help":
		fmt.Fprint(stdout, accountsUsage)
		return 0
	case "--json":
		return accountsList(ctx, cfg, append([]string{"--json"}, args...), stdout, stderr)
	case "list":
		return accountsList(ctx, cfg, args, stdout, stderr)
	case "add":
		return accountsAdd(ctx, cfg, args, stdout, stderr)
	case "use":
		return accountsUse(ctx, cfg, args, stdout, stderr)
	}
	ui.Say(stderr, "clx", ui.ToneFail, "accounts", "unknown subcommand: "+op)
	fmt.Fprint(stderr, accountsUsage)
	return 2
}

func accountsClient(cfg *config.Config) (*orchestrator.Client, *accountpool.Context, error) {
	client, err := orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		CABundlePath:  caBundlePath(cfg),
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
	})
	if err != nil {
		return nil, nil, err
	}
	authPath, err := claude.AuthPath()
	if err != nil {
		return nil, nil, err
	}
	client.Pool = accountpool.Load("claude", authPath, client.BaseURL)
	return client, client.Pool, nil
}

// scopeSessions lists live lease IDs of this scope: the inherited one inside
// a managed session first, then the markers of running wrappers.
func scopeSessions(pool *accountpool.Context) []string { return poolview.Sessions(pool) }

func isNotFound(err error) bool {
	var httpErr *orchestrator.HTTPError
	return errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusNotFound
}

func serverError(err error) string {
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		return httpErr.ServerMessage()
	}
	return err.Error()
}

func accountsList(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) int {
	asJSON := false
	for _, arg := range args {
		switch arg {
		case "--json":
			asJSON = true
		case "-h", "--help":
			fmt.Fprint(stdout, accountsUsage)
			return 0
		default:
			ui.Say(stderr, "clx", ui.ToneFail, "accounts", "unknown argument: "+arg)
			return 2
		}
	}
	client, pool, err := accountsClient(cfg)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", err.Error())
		return 1
	}
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	view, raw, err := poolview.Fetch(callCtx, client, pool, "claude")
	if asJSON && raw != nil {
		fmt.Fprintln(stdout, string(raw))
		return 0
	}
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", serverError(err))
		return 1
	}
	printAccounts(stdout, *view, pool.AccountID)
	return 0
}

// printAccounts is the pool table every wrapper's `accounts list` prints.
func printAccounts(w io.Writer, view accountsView, localBinding int64) {
	accountscli.PrintAccounts(w, view, localBinding, "Claude", "clx")
}

func accountsUse(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) int {
	if len(args) != 1 || args[0] == "-h" || args[0] == "--help" {
		fmt.Fprint(stderr, accountsUsage)
		return 2
	}
	var target any = "auto"
	if args[0] != "auto" {
		id, err := strconv.ParseInt(strings.TrimPrefix(args[0], "#"), 10, 64)
		if err != nil || id <= 0 {
			ui.Say(stderr, "clx", ui.ToneFail, "accounts", `target must be an account ID or "auto"`)
			return 2
		}
		target = id
	}
	client, pool, err := accountsClient(cfg)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", err.Error())
		return 1
	}
	sessions := scopeSessions(pool)
	callCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if len(sessions) == 0 {
		return accountsNextLaunch(callCtx, client, pool, target, stdout, stderr)
	}
	var res *accountpool.SwitchRequestResult
	for _, session := range sessions {
		res, err = accountpool.RequestSwitch(callCtx, client, "claude", session, target, "host")
		if err == nil || !isNotFound(err) {
			break
		}
	}
	if err != nil {
		if isNotFound(err) {
			return accountsNextLaunch(callCtx, client, pool, target, stdout, stderr)
		}
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", serverError(err))
		return 1
	}
	if res.AccountSwitch == nil {
		ui.Say(stdout, "clx", ui.ToneOK, "accounts", fmt.Sprintf("no switch needed: account #%d stays bound", res.BoundAccountID))
		return 0
	}
	name := res.AccountSwitch.AccountLabel
	if name == "" {
		name = "Account"
	}
	ui.Say(stdout, "clx", ui.ToneOK, "accounts", fmt.Sprintf("switch to #%d %s requested; running sessions switch within seconds, at their next request", res.AccountSwitch.AccountID, name))
	return 0
}

// accountsNextLaunch records the account for the next clx launch when no
// leased session of the scope runs (cxx 0.9.222). That launch asks for it
// and adopts whatever the server binds, and a scope another launch joins
// later moves with it: lease-less sessions still running are moved at the
// next forced boundary.
func accountsNextLaunch(ctx context.Context, client *orchestrator.Client, pool *accountpool.Context, target any, stdout, stderr io.Writer) int {
	view, _, err := poolview.Fetch(ctx, client, pool, "claude")
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", serverError(err))
		return 1
	}
	after := "no session of this scope runs"
	if _, leaseless := pool.LocalSessions(); leaseless > 0 {
		after = "running sessions without a lease move with the next launch"
	}
	return accountscli.NextLaunch(accountscli.Spec{Engine: "claude", Prefix: "clx", Product: "Claude"}, pool, view, target, after, stdout, stderr)
}

// enrollRoot is the private parent of enrollment directories. It lives under
// the home directory, never /tmp (a tmpfs on fleet hosts keeps it in RAM and
// may be shared); stale leftovers of killed runs are removed first.
func enrollRoot() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	root := filepath.Join(home, ".cxx", "claude-enroll")
	if err := os.MkdirAll(root, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(root, 0o700); err != nil {
		return "", err
	}
	if entries, err := os.ReadDir(root); err == nil {
		for _, entry := range entries {
			if info, err := entry.Info(); err == nil && time.Since(info.ModTime()) > enrollStaleAfter {
				_ = os.RemoveAll(filepath.Join(root, entry.Name()))
			}
		}
	}
	return root, nil
}

func accountsAdd(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) int {
	for _, arg := range args {
		if arg == "-h" || arg == "--help" {
			fmt.Fprint(stdout, accountsUsage)
			return 0
		}
	}
	if !cfg.Host.Secure {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", "insecure hosts cannot enroll additional accounts")
		return 1
	}
	client, _, err := accountsClient(cfg)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", err.Error())
		return 1
	}
	cli, err := claude.FindCLI()
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", err.Error())
		return 127
	}
	root, err := enrollRoot()
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", "login directory: "+err.Error())
		return 1
	}
	dir, err := os.MkdirTemp(root, "login-")
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", "login directory: "+err.Error())
		return 1
	}
	// The private directory holds a fresh refresh token: remove it on every
	// path, including an interrupted login (the context kills the child).
	defer os.RemoveAll(dir)
	if err := os.Chmod(dir, 0o700); err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", "login directory: "+err.Error())
		return 1
	}
	ui.Say(stdout, "clx", ui.ToneOK, "accounts", "isolated Claude login; ~/.claude and running sessions stay untouched")
	env, err := claude.EnrollmentEnv(dir)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", err.Error())
		return 1
	}
	cmd := exec.CommandContext(ctx, cli, append([]string{"auth", "login"}, args...)...)
	cmd.Env = env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, stdout, stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() > 0 {
			ui.Say(stderr, "clx", ui.ToneFail, "accounts", "Claude login aborted")
			return exitErr.ExitCode()
		}
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", "Claude login: "+err.Error())
		return 1
	}
	payload, err := claude.EnrollmentUpload(dir)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", err.Error())
		return 1
	}
	uploadCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	res, err := client.AuthEnroll(uploadCtx, payload)
	if err != nil {
		ui.Say(stderr, "clx", ui.ToneFail, "accounts", "upload: "+serverError(err))
		return 1
	}
	if res.AccountCreated {
		ui.Say(stdout, "clx", ui.ToneOK, "accounts", fmt.Sprintf("New account enrolled: #%d %s", res.AccountID, res.AccountLabel))
	} else {
		ui.Say(stdout, "clx", ui.ToneOK, "accounts", fmt.Sprintf("Existing account refreshed: #%d %s", res.AccountID, res.AccountLabel))
	}
	return 0
}
