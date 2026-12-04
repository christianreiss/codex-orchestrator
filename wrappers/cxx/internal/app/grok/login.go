package grok

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

type pendingLogin struct {
	Version   int             `json:"version"`
	CreatedAt time.Time       `json:"created_at"`
	Auth      json.RawMessage `json:"auth"`
}

func pendingLoginPath() (string, error) {
	state, err := native.StateDir()
	return filepath.Join(state, "pending-login.json"), err
}
func clearPendingLogin() error {
	path, err := pendingLoginPath()
	if err != nil {
		return err
	}
	err = os.Remove(path)
	if os.IsNotExist(err) {
		return nil
	}
	return err
}
func readPendingLogin() (pendingLogin, error) {
	path, err := pendingLoginPath()
	if err != nil {
		return pendingLogin{}, err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return pendingLogin{}, errors.New("no pending Grok login; run cgx login")
	}
	var pending pendingLogin
	if json.Unmarshal(data, &pending) != nil || pending.Version != 1 || pending.CreatedAt.IsZero() || pending.CreatedAt.After(time.Now().Add(5*time.Minute)) || time.Since(pending.CreatedAt) > 24*time.Hour {
		_ = clearPendingLogin()
		return pendingLogin{}, errors.New("pending Grok login expired; run cgx login")
	}
	return pending, nil
}
func safeAuthError(err error) string {
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		return fmt.Sprintf("Grok authentication rejected (HTTP %d, %s)", httpErr.StatusCode, httpErr.Code)
	}
	if err != nil {
		return "Grok authentication upload unavailable"
	}
	return "Grok login was not accepted"
}

// unnamedLogin reports the server's refusal of a login without a Grok
// `user_id` (409 account_identity_missing).
func unnamedLogin(err error) bool {
	var httpErr *orchestrator.HTTPError
	return errors.As(err, &httpErr) && httpErr.StatusCode == http.StatusConflict && httpErr.Code == "account_identity_missing"
}

func uploadLogin(ctx context.Context, client *orchestrator.Client, candidate json.RawMessage) error {
	body := map[string]any{"engine": "grok", "command": "store", "auth": candidate}
	var result orchestrator.AuthRetrieveResponse
	err := client.JSON(ctx, http.MethodPost, "/auth", body, &result, 0)
	var conflict *orchestrator.HTTPError
	if errors.As(err, &conflict) && conflict.StatusCode == http.StatusConflict && conflict.Code == "grok_generation_conflict" {
		id, generation := loginConflictMetadata([]byte(conflict.Body))
		if id <= 0 || generation <= 0 {
			return errors.New("Grok login account generation unavailable")
		}
		// Metadata comes from the locked head, including fenced/expired heads.
		// Retry once; another advancement remains a conflict.
		body["account_id"], body["base_canonical_generation"] = id, generation
		err = client.JSON(ctx, http.MethodPost, "/auth", body, &result, 0)
	}
	if err != nil {
		return err
	}
	if !result.AuthCandidateAccepted() {
		return errors.New("Grok login was not accepted as canonical")
	}
	return nil
}

// enrollUpload is uploadLogin with `enroll: true`: the login becomes a new
// pool account, or refreshes the account of the same subscription. Unlike a
// plain login it never retries a generation conflict against the locked head:
// the server refuses `enroll` with an account id, so the conflict is reported
// (sanitized, as HTTP 409 grok_generation_conflict) and the operator runs the
// enrollment again.
func enrollUpload(ctx context.Context, client *orchestrator.Client, candidate json.RawMessage) (*accountscli.EnrollResult, error) {
	return accountscli.Enroll(ctx, client, "grok", candidate)
}

func validateLogin(candidate json.RawMessage) error {
	var envelope struct {
		GrokAuth map[string]struct {
			Key      string    `json:"key"`
			Mode     string    `json:"auth_mode"`
			Refresh  string    `json:"refresh_token"`
			Issuer   string    `json:"oidc_issuer"`
			ClientID string    `json:"oidc_client_id"`
			Expires  time.Time `json:"expires_at"`
		} `json:"grok_auth"`
	}
	if json.Unmarshal(candidate, &envelope) != nil {
		return errors.New("invalid Grok login credential map")
	}
	c := envelope.GrokAuth[native.OfficialScope]
	if c.Mode != "oidc" || c.Key == "" || c.Refresh == "" || !c.Expires.After(time.Now()) || (c.Issuer != "" && c.Issuer != "https://auth.x.ai") || (c.ClientID != "" && c.ClientID != native.OfficialClientID) {
		return errors.New("fresh Grok subscription OAuth login required")
	}
	var raw struct {
		GrokAuth map[string]any `json:"grok_auth"`
	}
	if json.Unmarshal(candidate, &raw) != nil || keyBound(raw.GrokAuth) {
		return errors.New("key-bound (DPoP) Grok logins are not supported by central refresh; run cgx login again")
	}
	return nil
}

// keyBound reports a key-bound (DPoP) login anywhere in the credential map:
// a field whose name contains "dpop" with a non-empty value, or a DPoP token
// type. The on-disk shape of such a login is unobserved, so the match is
// broad, but an empty placeholder (null, "", false, {}, []) is not binding;
// the server applies the same rule.
func keyBound(value any) bool {
	switch v := value.(type) {
	case map[string]any:
		if t, ok := v["token_type"].(string); ok && strings.EqualFold(strings.TrimSpace(t), "dpop") {
			return true
		}
		for key, item := range v {
			if (strings.Contains(strings.ToLower(key), "dpop") && keyMaterial(item)) || keyBound(item) {
				return true
			}
		}
	case []any:
		for _, item := range v {
			if keyBound(item) {
				return true
			}
		}
	}
	return false
}
func login(ctx context.Context, cfg *config.Config, client *orchestrator.Client, args []string, stdout, stderr io.Writer) error {
	return runLogin(ctx, cfg, client, args, stdout, stderr, nil)
}

// enrollLogin is `cgx accounts add`: the same isolated device login, with
// the private home under ~/.cxx/grok-enroll, uploaded with `enroll: true` so
// a second subscription becomes its own pool account. Nothing is kept for a
// retry: a failed enrollment is simply run again.
func enrollLogin(ctx context.Context, cfg *config.Config, client *orchestrator.Client, args []string, stdout, stderr io.Writer) (*accountscli.EnrollResult, int, error) {
	for _, arg := range args {
		if arg == "retry" || arg == "--retry" {
			return nil, 2, errors.New("cgx accounts add takes no retry; run it again")
		}
	}
	result := &accountscli.EnrollResult{}
	if err := runLogin(ctx, cfg, client, args, stdout, stderr, result); err != nil {
		return nil, 1, err
	}
	return result, 0, nil
}

func runLogin(ctx context.Context, cfg *config.Config, client *orchestrator.Client, args []string, stdout, stderr io.Writer, enroll *accountscli.EnrollResult) error {
	retry := enroll == nil && len(args) == 1 && (args[0] == "retry" || args[0] == "--retry")
	if nativeAnyFlag(args, "--api-key", "--devbox") {
		return errors.New("cgx login accepts subscription OAuth only")
	}
	if retry && !cfg.Host.Secure {
		_ = clearPendingLogin()
		return errors.New("insecure hosts require a fresh cgx login")
	}
	home, err := native.Home()
	if err != nil {
		return err
	}
	activity, err := ipc.TryAcquireSharedPath(filepath.Join(home, ".cgx-sessions.lock"))
	if err != nil {
		return err
	}
	defer activity.Release()
	if err := native.SweepPrivateDirectories(); err != nil {
		return err
	}
	parent := ""
	if enroll != nil {
		// Leftovers of a killed enrollment are removed only once their
		// private-home fence is idle, never by age.
		parent, err = accountscli.EnrollRoot("grok", func(path string, _ os.FileInfo) { _, _ = native.RemoveIdlePrivateDirectory(path) })
		if err != nil {
			return err
		}
	}
	dir, err := os.MkdirTemp(parent, "cgx-login-")
	if err != nil {
		return err
	}
	private, err := native.GuardPrivateDirectory(dir, activity)
	if err != nil {
		return err
	}
	defer private.Close()
	previous := client.Pool
	client.Pool = accountpool.Load("grok", filepath.Join(dir, "auth.json"), cfg.Orchestrator.BaseURL)
	defer func() { client.Pool = previous }()
	var pending pendingLogin
	if retry {
		pending, err = readPendingLogin()
		if err != nil {
			return err
		}
	} else {
		path, err := native.FindCLI()
		if err != nil {
			return err
		}
		env := []string{}
		for _, entry := range native.NativeEnv(os.Environ()) {
			key, _, _ := strings.Cut(entry, "=")
			if hasArg([]string{key}, "GROK_AUTH", "GROK_AUTH_PROVIDER_COMMAND", "GROK_CONFIG", "GROK_CONFIG_PATH", "GROK_API_KEY", "XAI_API_KEY", "CXX_GROK_AUTH_SOCKET") || strings.HasPrefix(key, "GROK_OIDC_") || strings.HasPrefix(key, "GROK_OAUTH2_") {
				continue
			}
			env = append(env, entry)
		}
		env = native.SetEnv(env, "GROK_HOME", dir)
		env = native.SetEnv(env, "GROK_AUTH_PATH", filepath.Join(dir, "auth.json"))
		env = native.SetEnv(env, "GROK_DISABLE_API_KEY_AUTH", "1")
		if code := execute(ctx, path, append([]string{"login", "--device-auth"}, args...), env, stdout, stderr, private); code != 0 {
			return fmt.Errorf("Grok subscription login exited %d", code)
		}
		raw, err := os.ReadFile(filepath.Join(dir, "auth.json"))
		if err != nil {
			return err
		}
		created := time.Now().UTC()
		auth, err := json.Marshal(map[string]any{"last_refresh": created.Format(time.RFC3339Nano), "grok_auth": json.RawMessage(raw)})
		if err != nil {
			return err
		}
		pending = pendingLogin{Version: 1, CreatedAt: created, Auth: auth}
	}
	if err := validateLogin(pending.Auth); err != nil {
		_ = clearPendingLogin()
		return err
	}
	if enroll != nil {
		res, err := enrollUpload(ctx, client, pending.Auth)
		if err != nil {
			return fmt.Errorf("%s; run cgx accounts add again", safeAuthError(err))
		}
		*enroll = *res
		return nil
	}
	if err := uploadLogin(ctx, client, pending.Auth); err != nil {
		// A login that names no Grok user never gains one: retrying the same
		// file cannot succeed, so it is not kept for `cgx login retry`.
		if cfg.Host.Secure && !unnamedLogin(err) {
			path, pathErr := pendingLoginPath()
			if pathErr != nil {
				return pathErr
			}
			raw, _ := json.Marshal(pending)
			if saveErr := native.AtomicWrite(path, raw, 0o600); saveErr != nil {
				return errors.New("Grok login upload and protected pending storage failed; run cgx login")
			}
			return fmt.Errorf("%s; retry this protected login with cgx login retry within 24 hours", safeAuthError(err))
		}
		_ = clearPendingLogin()
		return fmt.Errorf("%s; run a fresh cgx login", safeAuthError(err))
	}
	if err := clearPendingLogin(); err != nil {
		return errors.New("Grok login accepted; pending credential cleanup failed")
	}
	return nil
}

func keyMaterial(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case map[string]any:
		return len(v) > 0
	case []any:
		return len(v) > 0
	}
	return true
}
