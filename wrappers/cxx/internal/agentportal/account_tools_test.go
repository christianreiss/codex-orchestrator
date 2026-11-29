package agentportal

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

type fakeAccountClient struct {
	live     bool
	refuse   string
	requests []string
	bodies   []map[string]any
}

func (f *fakeAccountClient) JSON(_ context.Context, method, path string, in, out any, _ int) error {
	f.requests = append(f.requests, method+" "+strings.SplitN(path, "?", 2)[0])
	if body, ok := in.(map[string]any); ok {
		f.bodies = append(f.bodies, body)
	}
	switch {
	case strings.HasPrefix(path, "/auth/accounts"):
		raw := `{"engine":"codex","bound_account_id":3,"live_switch":` + map[bool]string{true: "true", false: "false"}[f.live] + `,"accounts":[` +
			`{"id":3,"label":"a@x","state":"enabled","verified":true},{"id":5,"label":"b@x","state":"enabled","verified":true},{"id":7,"label":"c@x","state":"paused","verified":true}]}`
		*out.(*json.RawMessage) = json.RawMessage(raw)
	case path == "/auth/sessions/switch-request":
		if f.refuse != "" {
			return operatorerror.HTTPResponse{Status: http.StatusConflict, Code: f.refuse, Body: `{"status":"error","code":"` + f.refuse + `","message":"not live"}`}
		}
		raw := `{"bound_account_id":3,"binding_generation":4,"account_switch":{"account_id":5,"account_label":"b@x","binding_generation":4,"reason":"agent"}}`
		return json.Unmarshal([]byte(raw), out)
	}
	return nil
}

func accountToolsFixture(t *testing.T, engine string) *accountpool.Context {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	pool := accountpool.Load(engine, filepath.Join(home, "."+engine, "auth.json"), "https://fleet")
	pool.SessionID = "abcdef0123456789"
	return pool
}

func TestAccountToolsRecordNextLaunchWithoutLiveSwitch(t *testing.T) {
	for _, engine := range []string{"codex", "grok", "kimi"} {
		pool := accountToolsFixture(t, engine)
		client := &fakeAccountClient{}
		handler := NewAccountHandler(AccountTools{Engine: engine, Client: client, Pool: pool})
		out, err := handler(context.Background(), "switch", json.RawMessage(`{"target":5}`))
		if err != nil {
			t.Fatalf("%s: %v", engine, err)
		}
		result := out.(map[string]any)
		want := "Recorded; applies at the next launch of " + engine + "; this session keeps its account."
		if result["note"] != want || result["next_launch_account_id"] != int64(5) || result["account_switch"] != nil {
			t.Fatalf("%s: %v", engine, result)
		}
		for _, r := range client.requests {
			if strings.Contains(r, "switch-request") {
				t.Fatalf("%s: live request without live_switch", engine)
			}
		}
		if d := pool.Desired(); d == nil || d.AccountID != 5 || d.AccountLabel != "b@x" || d.By != "agent" {
			t.Fatalf("%s: stored %+v", engine, d)
		}
		status, err := handler(context.Background(), "status", nil)
		if err != nil {
			t.Fatal(err)
		}
		next, _ := status.(map[string]any)["next_launch_account"].(map[string]any)
		if next["account_id"] != int64(5) {
			t.Fatalf("%s: status %v", engine, status)
		}
		// Paused and unknown targets are refused; auto clears the choice.
		if _, err := handler(context.Background(), "switch", json.RawMessage(`{"target":7}`)); !hasCode(err, "account_switch_target_unavailable") {
			t.Fatalf("%s paused target: %v", engine, err)
		}
		if _, err := handler(context.Background(), "switch", json.RawMessage(`{"target":99}`)); !hasCode(err, "account_not_found") {
			t.Fatalf("%s unknown target: %v", engine, err)
		}
		out, err = handler(context.Background(), "switch", json.RawMessage(`{"target":"auto"}`))
		if err != nil || pool.Desired() != nil || !strings.Contains(out.(map[string]any)["note"].(string), "uses the pool policy") {
			t.Fatalf("%s auto: %v %v", engine, out, err)
		}
	}
}

func TestAccountToolsSwitchLiveWhenTheServerSaysSo(t *testing.T) {
	pool := accountToolsFixture(t, "grok")
	client := &fakeAccountClient{live: true}
	handler := NewAccountHandler(AccountTools{Engine: "grok", Client: client, Pool: pool})
	out, err := handler(context.Background(), "switch", json.RawMessage(`{"target":5}`))
	if err != nil || !strings.Contains(out.(map[string]any)["note"].(string), "takes effect live, once this launch's Grok sessions are idle") {
		t.Fatalf("live: %v %v", out, err)
	}
	if pool.Desired() != nil {
		t.Fatal("live switch recorded a next-launch choice")
	}
	// A scope that turns out not to switch live falls back to the next launch.
	client.refuse = "account_switch_unsupported_engine"
	out, err = handler(context.Background(), "switch", json.RawMessage(`{"target":5}`))
	if err != nil || out.(map[string]any)["next_launch_account_id"] != int64(5) {
		t.Fatalf("fallback: %v %v", out, err)
	}
	client.refuse = "account_switch_target_unavailable"
	if _, err := handler(context.Background(), "switch", json.RawMessage(`{"target":5}`)); !hasCode(err, "account_switch_target_unavailable") {
		t.Fatalf("other refusal: %v", err)
	}
}

func TestAccountToolsClaudeStaysLive(t *testing.T) {
	pool := accountToolsFixture(t, "claude")
	client := &fakeAccountClient{}
	handler := NewAccountHandler(AccountTools{Engine: "claude", Client: client, Pool: pool})
	if _, err := handler(context.Background(), "switch", json.RawMessage(`{"target":5}`)); err != nil {
		t.Fatal(err)
	}
	if len(client.requests) != 1 || client.requests[0] != "POST /auth/sessions/switch-request" {
		t.Fatalf("claude requests: %v", client.requests)
	}
	raw, err := handler(context.Background(), "status", nil)
	if _, ok := raw.(json.RawMessage); err != nil || !ok {
		t.Fatalf("claude status is passed through: %T %v", raw, err)
	}
	// cxx 0.9.222: a Claude launch without a lease answers through the pool
	// listing (no session) instead of refusing.
	pool.SessionID = ""
	before := len(client.requests)
	if _, err := handler(context.Background(), "status", nil); err != nil || len(client.requests) != before+1 || client.requests[before] != "GET /auth/accounts" {
		t.Fatalf("no lease: %v %v", err, client.requests)
	}
	if _, err := os.Stat(filepath.Join(os.Getenv("HOME"), ".cxx", "accounts")); !os.IsNotExist(err) {
		t.Fatal("claude recorded a next-launch choice")
	}
}

func hasCode(err error, code string) bool {
	var refusal *AccountError
	return errors.As(err, &refusal) && refusal.Code == code
}

// cxx 0.9.223: the agent is told when its switch really happens: Claude
// within seconds, also inside this turn; Codex and Kimi at an idle point by
// restarting the backend; Grok live once idle. None waits for a "turn
// boundary" any more.
func TestAccountSwitchNoteNamesEachEnginesTiming(t *testing.T) {
	for engine, want := range map[string]string{
		"claude": "within seconds, at the next request of every session of this host user, also inside this turn",
		"codex":  "at this session's next idle point, when the wrapper restarts its backend",
		"kimi":   "at this session's next idle point, when the wrapper restarts its backend",
		"grok":   "live, once this launch's Grok sessions are idle",
	} {
		pool := accountToolsFixture(t, engine)
		handler := NewAccountHandler(AccountTools{Engine: engine, Client: &fakeAccountClient{live: true}, Pool: pool})
		out, err := handler(context.Background(), "switch", json.RawMessage(`{"target":5}`))
		if err != nil {
			t.Fatalf("%s: %v", engine, err)
		}
		note, _ := out.(map[string]any)["note"].(string)
		if !strings.Contains(note, want) || strings.Contains(note, "turn boundary") {
			t.Fatalf("%s note: %q", engine, note)
		}
	}
}
