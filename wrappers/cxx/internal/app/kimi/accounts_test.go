package kimi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// The enrollment login mints its own device id in a fresh home: no shared
// device id is ever seeded into another subscription's login.
func TestAccountsAddEnrollsAnIsolatedDeviceLogin(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("KIMI_CODE_HOME", t.TempDir())
	marker := filepath.Join(t.TempDir(), "seed-home")
	t.Setenv("CKX_TEST_SEED_MARKER", marker)
	bin := filepath.Join(t.TempDir(), "kimi")
	script := `#!/bin/sh
[ "$1" = login ] || exit 9
[ -e "$KIMI_CODE_HOME/device_id" ] && exit 6
printf '%s' "$KIMI_CODE_HOME" > "$CKX_TEST_SEED_MARKER"
mkdir -p "$KIMI_CODE_HOME/credentials"
printf '3f9c5d7e-2a4b-4c6d-8e0f-1a2b3c4d5e6f' > "$KIMI_CODE_HOME/device_id"
printf '%s' '{"access_token":"second-access","refresh_token":"second-refresh","expires_at":` + strconv.FormatInt(time.Now().Add(time.Hour).Unix(), 10) + `,"expires_in":900,"scope":"kimi-code","token_type":"Bearer"}' > "$KIMI_CODE_HOME/credentials/kimi-code.json"
`
	if err := os.WriteFile(bin, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CKX_KIMI_BIN", bin)
	var body map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		io.WriteString(w, `{"status":"updated","account_id":12,"account_label":"Kimi Code account","account_created":true,"verification_state":"verified"}`)
	}))
	defer server.Close()
	cfg := &config.Config{Engine: config.EngineKimi, Host: config.Host{Secure: true}}
	client := &orchestrator.Client{BaseURL: server.URL, HTTP: server.Client()}
	res, code, err := enrollLogin(context.Background(), cfg, client, nil, io.Discard, io.Discard)
	if err != nil || code != 0 || res.AccountID != 12 || !res.AccountCreated {
		t.Fatalf("enroll: %+v code=%d err=%v", res, code, err)
	}
	auth, _ := body["auth"].(map[string]any)
	if body["enroll"] != true || body["session_id"] != nil || body["account_id"] != nil || auth["device_id"] != "3f9c5d7e-2a4b-4c6d-8e0f-1a2b3c4d5e6f" {
		t.Fatalf("enroll body: %v", body)
	}
	raw, _ := os.ReadFile(marker)
	if !strings.HasPrefix(string(raw), filepath.Join(home, ".cxx", "kimi-enroll", "ckx-login-")) {
		t.Fatalf("login home %q", raw)
	}
	if _, err := os.Stat(string(raw)); !os.IsNotExist(err) {
		t.Fatal("enrollment home retained")
	}
}

func TestAccountsCommandParses(t *testing.T) {
	for _, args := range [][]string{{"accounts", "use", "5"}, {"accounts", "--json"}, {"accounts", "list", "--json"}, {"accounts", "add", "--device-auth"}} {
		o, err := parse(args)
		if err != nil || o.command != "accounts" || strings.Join(o.args, " ") != strings.Join(args[1:], " ") {
			t.Fatalf("parse %v: %+v %v", args, o, err)
		}
	}
	var stdout, stderr bytes.Buffer
	if code := Run([]string{"accounts", "--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "ckx accounts use <id|auto>") {
		t.Fatalf("help: code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
}
