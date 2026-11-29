package accountscli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
)

type fakeClient struct {
	live     bool
	empty    bool
	refuse   string
	requests []string
	bodies   []map[string]any
}

func (f *fakeClient) JSON(_ context.Context, method, path string, in, out any, _ int) error {
	f.requests = append(f.requests, method+" "+strings.SplitN(path, "?", 2)[0])
	if body, ok := in.(map[string]any); ok {
		f.bodies = append(f.bodies, body)
	}
	switch {
	case strings.HasPrefix(path, "/auth/accounts"):
		accounts := `[{"id":3,"label":"a@x","state":"enabled","verified":true,"short_used_percent":12,"weekly_used_percent":40,"active_sessions":1},{"id":5,"label":"b@x","state":"enabled","verified":true},{"id":7,"label":"c@x","state":"paused","verified":false}]`
		if f.empty {
			accounts = `[]`
		}
		live := "false"
		if f.live {
			live = "true"
		}
		*out.(*json.RawMessage) = json.RawMessage(`{"engine":"grok","policy":{"mode":"auto","strategy":"balanced","spread":"normal","spread_points":20,"min_dwell_minutes":15},"bound_account_id":3,"binding_generation":2,"live_switch":` + live + `,"accounts":` + accounts + `}`)
	case path == "/auth/sessions/switch-request":
		if f.refuse != "" {
			return operatorerror.HTTPResponse{Status: http.StatusConflict, Code: f.refuse, Body: `{"status":"error","code":"` + f.refuse + `","message":"refused"}`}
		}
		return json.Unmarshal([]byte(`{"bound_account_id":3,"binding_generation":2,"account_switch":{"account_id":5,"account_label":"b@x","binding_generation":2,"reason":"host"}}`), out)
	case path == "/auth":
		return json.Unmarshal([]byte(`{"status":"updated","account_id":8,"account_label":"new@x","account_created":true,"verification_state":"verified"}`), out)
	}
	return nil
}

func fixture(t *testing.T, client *fakeClient, engine string) (Spec, *accountpool.Context) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("CXX_PROVIDER_SESSION_ID", "")
	pool := accountpool.Load(engine, filepath.Join(home, "."+engine, "auth.json"), "https://fleet")
	spec := Spec{Engine: engine, Prefix: "cgx", Product: "Grok", Secure: true,
		Client: func() (accountpool.Client, *accountpool.Context, error) { return client, pool, nil }}
	return spec, pool
}

func TestUseRecordsTheNextLaunchWithoutLiveSwitching(t *testing.T) {
	client := &fakeClient{}
	spec, pool := fixture(t, client, "grok")
	// A running session of the scope does not change that.
	t.Setenv("CXX_PROVIDER_SESSION_ID", "abcdef0123456789")
	var stdout, stderr bytes.Buffer
	if code := Run(context.Background(), spec, []string{"use", "#5"}, &stdout, &stderr); code != 0 {
		t.Fatalf("code=%d err=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "#5 b@x recorded for the next Grok launch; running sessions keep their account") {
		t.Fatalf("output: %s", stdout.String())
	}
	for _, r := range client.requests {
		if strings.Contains(r, "switch-request") {
			t.Fatal("live request without live_switch")
		}
	}
	if d := pool.Desired(); d == nil || d.AccountID != 5 || d.By != "host" {
		t.Fatalf("stored: %+v", d)
	}
	stdout.Reset()
	if code := Run(context.Background(), spec, []string{"list"}, &stdout, &stderr); code != 0 {
		t.Fatal(stderr.String())
	}
	for _, want := range []string{"Policy: auto · balanced · band normal (20 points) · dwell 15 min", "*  3", "12 %", "Bound: #3 (generation 2)", "Next launch: #5 b@x (cgx accounts use auto clears it)"} {
		if !strings.Contains(stdout.String(), want) {
			t.Fatalf("missing %q in:\n%s", want, stdout.String())
		}
	}
	for _, bad := range []string{"7", "99"} {
		stderr.Reset()
		if code := Run(context.Background(), spec, []string{"use", bad}, &stdout, &stderr); code != 1 {
			t.Fatalf("use %s: code=%d", bad, code)
		}
	}
	if !strings.Contains(stderr.String(), "Account #99 is not in the grok pool") {
		t.Fatalf("unknown target: %s", stderr.String())
	}
	stdout.Reset()
	if code := Run(context.Background(), spec, []string{"use", "auto"}, &stdout, &stderr); code != 0 || pool.Desired() != nil || !strings.Contains(stdout.String(), "next-launch account cleared") {
		t.Fatalf("auto: code=%d out=%s", code, stdout.String())
	}
	if code := Run(context.Background(), spec, []string{"use", "x"}, &stdout, &stderr); code != 2 {
		t.Fatalf("bad target code=%d", code)
	}
}

func TestUseSwitchesLiveWhereTheServerAllows(t *testing.T) {
	client := &fakeClient{live: true}
	spec, pool := fixture(t, client, "grok")
	var stdout, stderr bytes.Buffer
	// No running session: the next launch.
	if code := Run(context.Background(), spec, []string{"use", "5"}, &stdout, &stderr); code != 0 || pool.Desired() == nil {
		t.Fatalf("no session: code=%d %s", code, stderr.String())
	}
	_, _ = pool.ClearDesired()
	t.Setenv("CXX_PROVIDER_SESSION_ID", "abcdef0123456789")
	stdout.Reset()
	if code := Run(context.Background(), spec, []string{"use", "5"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "switch to #5 b@x requested; running sessions switch live, once its Grok sessions are idle") {
		t.Fatalf("live: code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
	if b := client.bodies[len(client.bodies)-1]; b["engine"] != "grok" || b["reason"] != "host" || b["account_id"] != int64(5) {
		t.Fatalf("switch body: %v", b)
	}
	if pool.Desired() != nil {
		t.Fatal("live switch recorded a next-launch choice")
	}
	client.refuse = "account_switch_unsupported_engine"
	stdout.Reset()
	if code := Run(context.Background(), spec, []string{"use", "5"}, &stdout, &stderr); code != 0 || pool.Desired() == nil {
		t.Fatalf("fallback: code=%d out=%s", code, stdout.String())
	}
	client.refuse = "account_switch_target_unavailable"
	if code := Run(context.Background(), spec, []string{"use", "5"}, &stdout, &stderr); code != 1 {
		t.Fatalf("refusal code=%d", code)
	}
}

func TestListEmptyPoolNamesTheEngine(t *testing.T) {
	spec, _ := fixture(t, &fakeClient{empty: true}, "grok")
	var stdout, stderr bytes.Buffer
	if code := Run(context.Background(), spec, nil, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "No Grok accounts in the pool. Sign in with cgx login (first) or cgx accounts add (more).") {
		t.Fatalf("code=%d out=%s", code, stdout.String())
	}
	stdout.Reset()
	if code := Run(context.Background(), spec, []string{"--json"}, &stdout, &stderr); code != 0 || !json.Valid(stdout.Bytes()) {
		t.Fatalf("json: %s", stdout.String())
	}
	if code := Run(context.Background(), spec, []string{"bogus"}, &stdout, &stderr); code != 2 {
		t.Fatalf("unknown subcommand code=%d", code)
	}
}

func TestAddRefusesInsecureHostsAndReportsEnrollment(t *testing.T) {
	spec, _ := fixture(t, &fakeClient{}, "grok")
	called := 0
	spec.Add = func(context.Context, []string, io.Writer, io.Writer) (*EnrollResult, int, error) {
		called++
		return &EnrollResult{AccountID: 8, AccountLabel: "new@x", AccountCreated: called == 1}, 0, nil
	}
	var stdout, stderr bytes.Buffer
	spec.Secure = false
	if code := Run(context.Background(), spec, []string{"add"}, &stdout, &stderr); code != 1 || called != 0 {
		t.Fatalf("insecure: code=%d called=%d", code, called)
	}
	spec.Secure = true
	if code := Run(context.Background(), spec, []string{"add"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "New account enrolled: #8 new@x") {
		t.Fatalf("add: %s", stdout.String())
	}
	if code := Run(context.Background(), spec, []string{"add"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "Existing account refreshed: #8 new@x") {
		t.Fatalf("refresh: %s", stdout.String())
	}
	spec.Add = func(context.Context, []string, io.Writer, io.Writer) (*EnrollResult, int, error) {
		return nil, 3, errors.New("login aborted")
	}
	if code := Run(context.Background(), spec, []string{"add"}, &stdout, &stderr); code != 3 {
		t.Fatalf("aborted code=%d", code)
	}
}

func TestEnrollSendsNoBinding(t *testing.T) {
	client := &fakeClient{}
	res, err := Enroll(context.Background(), client, "kimi", json.RawMessage(`{"kimi_code":{}}`))
	if err != nil || res.AccountID != 8 || !res.AccountCreated {
		t.Fatalf("enroll: %+v %v", res, err)
	}
	b := client.bodies[0]
	if b["enroll"] != true || b["command"] != "store" || b["engine"] != "kimi" || b["session_id"] != nil || b["account_id"] != nil {
		t.Fatalf("enroll body: %v", b)
	}
}

func TestPrintAccountsMatchesClaudeTable(t *testing.T) {
	var view poolview.View
	raw := `{"policy":{"mode":"auto","strategy":"exhaust","soft_ceiling":90,"hard_ceiling":99,"min_dwell_minutes":15},"bound_account_id":3,
	"accounts":[{"id":3,"label":"a@x.de","email":"other@x.de","state":"enabled","verified":true,"plan":"Pro","short_used_percent":12.4,"weekly_used_percent":null,"active_sessions":2}],
	"account_switch":{"account_id":5,"account_label":"b","binding_generation":2,"reason":"admin"},
	"recommendation":{"action":"continue","message":"keep working"}}`
	if err := json.Unmarshal([]byte(raw), &view); err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	PrintAccounts(&out, view, 0, "Codex", "cdx")
	for _, want := range []string{"Policy: auto · exhaust · ceilings 90/99 % · dwell 15 min", "a@x.de <other@x.de>", "12 %", "–", "Pro", "Pending switch: → #5 b (reason: admin), effective at the next idle point, by restarting the backend", "Recommendation (continue): keep working"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %q in:\n%s", want, out.String())
		}
	}
	// cxx 0.9.223: no engine is told a switch waits for a turn boundary;
	// Claude switches within seconds, also inside a running turn.
	for prefix, want := range map[string]string{"clx": "effective within seconds, at the next request, also inside a running turn", "cgx": "effective live, once its Grok sessions are idle", "ckx": "effective at the next idle point, by restarting the backend"} {
		out.Reset()
		PrintAccounts(&out, view, 0, "x", prefix)
		if !strings.Contains(out.String(), want) || strings.Contains(out.String(), "turn boundary") {
			t.Fatalf("%s: missing %q in:\n%s", prefix, want, out.String())
		}
	}
	for _, prefix := range []string{"cdx", "clx", "cgx", "ckx"} {
		if strings.Contains(Usage(prefix, "x"), "turn boundary") {
			t.Fatalf("%s usage still names a turn boundary", prefix)
		}
	}
}

// Grok: every running launch is its own scope, so each one is asked.
func TestUseAsksEveryLaunchScopeWhenEachSessionIsItsOwn(t *testing.T) {
	client := &fakeClient{live: true}
	spec, _ := fixture(t, client, "grok")
	spec.EachSession = true
	home, _ := os.UserHomeDir()
	server := sha256.Sum256([]byte("https://fleet"))
	markers := filepath.Join(home, ".grok", ".cxx-account-"+hex.EncodeToString(server[:8])+".sessions")
	if err := os.MkdirAll(markers, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(map[string]any{"session_id": "0123456789abcdef", "pid": os.Getpid(), "started_at": time.Now().UTC()})
	if err := os.WriteFile(filepath.Join(markers, "0123456789abcdef.json"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("CXX_PROVIDER_SESSION_ID", "abcdef0123456789")
	var stdout, stderr bytes.Buffer
	if code := Run(context.Background(), spec, []string{"use", "5"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "switch to #5 b@x requested") {
		t.Fatalf("code=%d out=%s err=%s", code, stdout.String(), stderr.String())
	}
	var asked []any
	for _, b := range client.bodies {
		if b["reason"] == "host" {
			asked = append(asked, b["session_id"])
		}
	}
	if len(asked) != 2 || asked[0] != "abcdef0123456789" || asked[1] != "0123456789abcdef" {
		t.Fatalf("asked %v", asked)
	}
	// A scope that cannot switch live is skipped; with none left, the next launch.
	client.refuse = "account_switch_unsupported_engine"
	stdout.Reset()
	if code := Run(context.Background(), spec, []string{"use", "5"}, &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "recorded for the next Grok launch") {
		t.Fatalf("fallback: code=%d out=%s", code, stdout.String())
	}
}
