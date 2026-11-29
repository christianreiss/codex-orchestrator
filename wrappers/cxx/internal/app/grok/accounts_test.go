package grok

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

func TestAccountsAddEnrollsAnIsolatedDeviceLogin(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("GROK_HOME", filepath.Join(t.TempDir(), "native"))
	var envelope struct {
		Native json.RawMessage `json:"grok_auth"`
	}
	_ = json.Unmarshal(loginFixture(t), &envelope)
	record := filepath.Join(t.TempDir(), "record")
	cli := filepath.Join(t.TempDir(), "grok")
	script := "#!/bin/sh\n[ \"$1\" = login ] || exit 9\nprintf '%s' \"$GROK_HOME\" > " + record + "\ncat >\"$GROK_AUTH_PATH\" <<'CGX_FIXTURE'\n" + string(envelope.Native) + "\nCGX_FIXTURE\n"
	if err := os.WriteFile(cli, []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CGX_GROK_BIN", cli)
	var bodies []map[string]any
	conflict := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		bodies = append(bodies, body)
		w.Header().Set("Content-Type", "application/json")
		if conflict {
			w.WriteHeader(409)
			_, _ = w.Write([]byte(`{"error":{"code":"grok_generation_conflict","account_id":7001,"canonical_generation":17}}`))
			return
		}
		_, _ = w.Write([]byte(`{"status":"updated","account_id":7001,"account_label":"second@x","account_created":false,"verification_state":"verified"}`))
	}))
	defer server.Close()
	previous := &accountpool.Context{Engine: "grok", AccountID: 99, SessionID: "active-original"}
	client := &orchestrator.Client{BaseURL: server.URL, HTTP: server.Client(), Pool: previous}
	cfg := &config.Config{Host: config.Host{Secure: true}, Orchestrator: config.Orchestrator{BaseURL: server.URL}}
	var out, errout bytes.Buffer
	res, code, err := enrollLogin(context.Background(), cfg, client, nil, &out, &errout)
	if err != nil || code != 0 || res.AccountID != 7001 || res.AccountLabel != "second@x" || res.AccountCreated {
		t.Fatalf("enroll: %+v code=%d err=%v", res, code, err)
	}
	if len(bodies) != 1 || bodies[0]["enroll"] != true || bodies[0]["session_id"] != nil || bodies[0]["account_id"] != nil || bodies[0]["base_canonical_generation"] != nil {
		t.Fatalf("enroll uploads: %v", bodies)
	}
	if client.Pool != previous {
		t.Fatal("active account binding changed")
	}
	used, _ := os.ReadFile(record)
	if !strings.HasPrefix(string(used), filepath.Join(home, ".cxx", "grok-enroll", "cgx-login-")) {
		t.Fatalf("login home %q", used)
	}
	if _, err := os.Stat(string(used)); !os.IsNotExist(err) {
		t.Fatal("enrollment home not removed")
	}
	if path, _ := pendingLoginPath(); path != "" {
		if _, err := os.Stat(path); !os.IsNotExist(err) {
			t.Fatal("enrollment kept a pending login")
		}
	}
	// A locked head is reported, never retried with an account id (the
	// server refuses enroll with account_id).
	conflict, bodies = true, nil
	if _, _, err := enrollLogin(context.Background(), cfg, client, nil, &out, &errout); err == nil || !strings.Contains(err.Error(), "HTTP 409, grok_generation_conflict") || len(bodies) != 1 {
		t.Fatalf("conflict: %v uploads=%d", err, len(bodies))
	}
	if _, _, err := enrollLogin(context.Background(), cfg, client, []string{"retry"}, &out, &errout); err == nil {
		t.Fatal("enrollment accepted retry")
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
	if code := Run([]string{"accounts", "--help"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "cgx accounts use <id|auto>") {
		t.Fatalf("help: code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
}
