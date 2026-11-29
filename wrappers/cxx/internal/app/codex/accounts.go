package codexapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/ui"
)

// cmdAccounts is `cdx accounts [list|add|use]`, Claude's grammar for the Codex pool.
func cmdAccounts(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) int {
	return accountscli.Run(ctx, codexAccountsSpec(cfg), args, stdout, stderr)
}

func codexAccountsSpec(cfg *config.Config) accountscli.Spec {
	return accountscli.Spec{
		Engine:  config.EngineCodex,
		Prefix:  "cdx",
		Product: "Codex",
		Secure:  cfg.Host.Secure,
		Client: func() (accountpool.Client, *accountpool.Context, error) {
			client, err := accountsAPIClient(cfg)
			if err != nil {
				return nil, nil, err
			}
			authPath, err := codex.AuthPath()
			if err != nil {
				return nil, nil, err
			}
			client.Pool = accountpool.Load(config.EngineCodex, authPath, client.BaseURL)
			return client, client.Pool, nil
		},
		Add: func(ctx context.Context, args []string, stdout, stderr io.Writer) (*accountscli.EnrollResult, int, error) {
			return codexEnroll(ctx, cfg, args, stdout, stderr)
		},
	}
}

func accountsAPIClient(cfg *config.Config) (*orchestrator.Client, error) {
	return orchestrator.New(orchestrator.Options{
		BaseURL:       cfg.Orchestrator.BaseURL,
		APIKey:        cfg.Orchestrator.APIKey,
		AllowInsecure: cfg.Orchestrator.AllowInsecure,
		CABundlePath:  configuredCABundle(cfg),
	})
}

// codexLoginEnv is the native login's environment: the isolated CODEX_HOME
// and nothing that points Codex at the orchestrator gateway or an API key.
func codexLoginEnv(home string) []string {
	env := []string{}
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		switch key {
		case "CODEX_HOME", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY":
			continue
		}
		env = append(env, entry)
	}
	return append(env, "CODEX_HOME="+home)
}

// codexEnroll signs in another ChatGPT account with the native `codex login`
// in a private CODEX_HOME under ~/.cxx/codex-enroll, uploads it with
// `enroll: true` and removes the directory on every path. ~/.codex and the
// running sessions stay untouched.
func codexEnroll(ctx context.Context, cfg *config.Config, args []string, stdout, stderr io.Writer) (*accountscli.EnrollResult, int, error) {
	for _, arg := range args {
		if arg == "--with-api-key" || arg == "--api-key" || strings.HasPrefix(arg, "--api-key=") {
			return nil, 2, errors.New("cdx accounts add signs in a ChatGPT subscription; API keys are not pool accounts")
		}
	}
	cli, err := codex.FindCLI()
	if err != nil {
		return nil, 127, err
	}
	root, err := accountscli.EnrollRoot(config.EngineCodex, nil)
	if err != nil {
		return nil, 1, fmt.Errorf("login directory: %w", err)
	}
	dir, err := os.MkdirTemp(root, "login-")
	if err != nil {
		return nil, 1, fmt.Errorf("login directory: %w", err)
	}
	// The private directory holds a fresh refresh token: remove it on every
	// path, including an interrupted login (the context kills the child).
	defer os.RemoveAll(dir)
	if err := os.Chmod(dir, 0o700); err != nil {
		return nil, 1, fmt.Errorf("login directory: %w", err)
	}
	// The fleet syncs auth.json; a keyring store would hide the new login.
	if err := os.WriteFile(filepath.Join(dir, "config.toml"), []byte("cli_auth_credentials_store = \"file\"\n"), 0o600); err != nil {
		return nil, 1, fmt.Errorf("login directory: %w", err)
	}
	ui.Say(stdout, "cdx", ui.ToneOK, "accounts", "isolated Codex login; ~/.codex and running sessions stay untouched")
	cmd := exec.CommandContext(ctx, cli, append([]string{"login"}, args...)...)
	cmd.Env = codexLoginEnv(dir)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, stdout, stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) && exitErr.ExitCode() > 0 {
			return nil, exitErr.ExitCode(), errors.New("Codex login aborted")
		}
		return nil, 1, fmt.Errorf("Codex login: %w", err)
	}
	payload, err := codexEnrollmentPayload(filepath.Join(dir, "auth.json"))
	if err != nil {
		return nil, 1, err
	}
	// No account binding: this login is not the host's scope. The client
	// observes answers into a pool, and without one it would pick ~/.codex;
	// the isolated home's own pool keeps the enrolled account out of it.
	client, err := accountsAPIClient(cfg)
	if err != nil {
		return nil, 1, err
	}
	client.Pool = accountpool.Load(config.EngineCodex, filepath.Join(dir, "auth.json"), client.BaseURL)
	uploadCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	res, err := accountscli.Enroll(uploadCtx, client, config.EngineCodex, payload)
	if err != nil {
		return nil, 1, fmt.Errorf("upload: %s", serverMessage(err))
	}
	return res, 0, nil
}

// codexEnrollmentPayload reads the isolated login: a ChatGPT subscription
// login with tokens and a refresh time, never an API key.
func codexEnrollmentPayload(path string) (json.RawMessage, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, errors.New("Codex login wrote no auth.json")
	}
	var doc struct {
		Tokens *struct {
			AccessToken  string `json:"access_token"`
			RefreshToken string `json:"refresh_token"`
			AccountID    string `json:"account_id"`
		} `json:"tokens"`
		LastRefresh string `json:"last_refresh"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return nil, errors.New("Codex login wrote an unreadable auth.json")
	}
	if doc.Tokens == nil || doc.Tokens.AccessToken == "" || doc.Tokens.RefreshToken == "" {
		return nil, errors.New("Codex login produced no ChatGPT subscription tokens")
	}
	if strings.TrimSpace(doc.LastRefresh) == "" {
		var full map[string]any
		_ = json.Unmarshal(raw, &full)
		full["last_refresh"] = time.Now().UTC().Format(time.RFC3339Nano)
		return json.Marshal(full)
	}
	return json.RawMessage(raw), nil
}

func serverMessage(err error) string {
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		var env struct {
			Message string `json:"message"`
		}
		if json.Unmarshal([]byte(httpErr.Body), &env) == nil && env.Message != "" {
			return env.Message
		}
	}
	return err.Error()
}
