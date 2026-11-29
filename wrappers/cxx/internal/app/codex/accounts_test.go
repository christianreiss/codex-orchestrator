package codexapp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

const fakeCodexLogin = `#!/bin/sh
# Fake native Codex: record the isolated home and write a ChatGPT login there.
printf '%s|%s|%s' "$CODEX_HOME" "$OPENAI_API_KEY" "$(cat "$CODEX_HOME/config.toml")" > "$ENROLL_RECORD"
[ "$1" = "login" ] || exit 9
[ -n "$FAIL_LOGIN" ] && exit 3
printf '{"tokens":{"access_token":"second-access","refresh_token":"second-refresh","account_id":"acct-2"},"last_refresh":"2026-11-28T00:00:00Z"}' > "$CODEX_HOME/auth.json"
`

func TestCodexAccountsAddEnrollsThroughAnIsolatedHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CODEX_HOME", "")
	t.Setenv("OPENAI_API_KEY", "must-not-leak")
	bin := filepath.Join(t.TempDir(), "codex")
	if err := os.WriteFile(bin, []byte(fakeCodexLogin), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CDX_CODEX_BIN", bin)
	record := filepath.Join(t.TempDir(), "record")
	t.Setenv("ENROLL_RECORD", record)
	native := filepath.Join(home, ".codex", "auth.json")
	if err := os.MkdirAll(filepath.Dir(native), 0o700); err != nil {
		t.Fatal(err)
	}
	original := []byte(`{"tokens":{"access_token":"first","refresh_token":"first-r","account_id":"acct-1"},"last_refresh":"2026-11-01T00:00:00Z"}`)
	if err := os.WriteFile(native, original, 0o600); err != nil {
		t.Fatal(err)
	}
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		_, _ = w.Write([]byte(`{"status":"updated","account_id":6,"account_label":"ChatGPT account","account_created":true,"verification_state":"verified"}`))
	}))
	defer server.Close()
	cfg := &config.Config{Host: config.Host{Secure: true}, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture"}}
	pool := accountpool.Load("codex", native, server.URL)
	pool.Observe("/auth", []byte(`{"account_id":3,"verification_state":"verified"}`))
	var stdout, stderr bytes.Buffer
	if code := cmdAccounts(context.Background(), cfg, []string{"add", "--device-auth"}, &stdout, &stderr); code != 0 {
		t.Fatalf("code=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "New account enrolled: #6 ChatGPT account") {
		t.Fatalf("output: %s", stdout.String())
	}
	if body["enroll"] != true || body["engine"] != "codex" || body["session_id"] != nil || body["account_id"] != nil {
		t.Fatalf("enroll body: %v", body)
	}
	auth, _ := body["auth"].(map[string]any)
	if tokens, _ := auth["tokens"].(map[string]any); tokens["access_token"] != "second-access" {
		t.Fatalf("uploaded payload: %v", auth)
	}
	used, _ := os.ReadFile(record)
	parts := strings.SplitN(string(used), "|", 3)
	root := filepath.Join(home, ".cxx", "codex-enroll")
	if len(parts) != 3 || !strings.HasPrefix(parts[0], root+string(os.PathSeparator)) || parts[1] != "" || !strings.Contains(parts[2], `cli_auth_credentials_store = "file"`) {
		t.Fatalf("native login environment: %q", used)
	}
	if _, err := os.Stat(parts[0]); !os.IsNotExist(err) {
		t.Fatal("enrollment directory not removed")
	}
	if raw, _ := os.ReadFile(native); !bytes.Equal(raw, original) {
		t.Fatal("~/.codex/auth.json changed")
	}
	if bound := accountpool.Load("codex", native, server.URL).AccountID; bound != 3 {
		t.Fatalf("enrollment rebound the scope to %d", bound)
	}
	t.Setenv("FAIL_LOGIN", "1")
	body = nil
	if code := cmdAccounts(context.Background(), cfg, []string{"add"}, &stdout, &stderr); code != 3 || body != nil {
		t.Fatalf("failed login: code=%d body=%v", code, body)
	}
	if code := cmdAccounts(context.Background(), cfg, []string{"add", "--with-api-key"}, &stdout, &stderr); code != 2 {
		t.Fatalf("api key login code=%d", code)
	}
}

func TestCodexEnrollmentPayloadNeedsSubscriptionTokens(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "auth.json")
	if _, err := codexEnrollmentPayload(path); err == nil {
		t.Fatal("missing file accepted")
	}
	_ = os.WriteFile(path, []byte(`{"OPENAI_API_KEY":"sk-x"}`), 0o600)
	if _, err := codexEnrollmentPayload(path); err == nil {
		t.Fatal("API-key login accepted")
	}
	_ = os.WriteFile(path, []byte(`{"tokens":{"access_token":"a","refresh_token":"r"}}`), 0o600)
	raw, err := codexEnrollmentPayload(path)
	var doc map[string]any
	if err != nil || json.Unmarshal(raw, &doc) != nil || doc["last_refresh"] == nil {
		t.Fatalf("payload without last_refresh: %s %v", raw, err)
	}
}

func TestCodexAccountsDispatch(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"accounts"}, ""},
		{[]string{"accounts", "--json"}, "--json"},
		{[]string{"accounts", "list", "--json"}, "list --json"},
		{[]string{"accounts", "use", "#5"}, "use #5"},
		{[]string{"accounts", "add", "--device-auth"}, "add --device-auth"},
	} {
		f, positional, passthrough := parseFlags(tc.args)
		sub, subArgs := resolveCommand(f, positional)
		if f.helpPassthrough || sub != "accounts" || strings.Join(append(subArgs, passthrough...), " ") != tc.want {
			t.Fatalf("%v: sub=%q args=%v passthrough=%v help=%v", tc.args, sub, subArgs, passthrough, f.helpPassthrough)
		}
	}
	if !wrapperOwnedSubcommands["accounts"] {
		t.Fatal("accounts is not wrapper-owned")
	}
	var stdout, stderr bytes.Buffer
	if code := runMode([]string{"accounts", "--help"}, &stdout, &stderr, false); code != 0 || !strings.Contains(stdout.String(), "cdx accounts use <id|auto>") {
		t.Fatalf("help: code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
}
