package accountpool

import (
	"context"
	"encoding/json"
	"path/filepath"
	"testing"
)

// A launch that can only restart its backend says so on the commit (and on
// the repeated commit that reports an unfinished write), so the server words
// the session notice for a restart. Live and mode-less launches send nothing.
func TestCommitCarriesRestartSwitchMode(t *testing.T) {
	ok := `{"account_id":7,"verification_state":"verified","auth":{"tokens":{}}}`
	for _, tc := range []struct {
		modes []string
		want  any
	}{
		{nil, nil},
		{[]string{SwitchModeLive}, nil},
		{[]string{SwitchModeLive, SwitchModeRestart}, nil},
		{[]string{SwitchModeRestart}, SwitchModeRestart},
	} {
		c := boundContext(t)
		c.SwitchModes = tc.modes
		client := &beatClient{responses: []string{ok, ok}}
		d := SwitchDirective{AccountID: 7, BindingGeneration: 2, Urgent: true}
		if _, err := c.CommitSwitch(context.Background(), client, d); err != nil {
			t.Fatal(err)
		}
		if err := c.ReportUnfinishedSwitch(context.Background(), client, d); err != nil {
			t.Fatal(err)
		}
		for i, body := range client.bodies {
			if got := body["switch_mode"]; got != tc.want {
				t.Fatalf("modes %v request %d: switch_mode = %v, want %v", tc.modes, i, got, tc.want)
			}
		}
		if client.bodies[1]["credential_write"] != "unfinished" {
			t.Fatalf("second request is not the unfinished report: %v", client.bodies[1])
		}
	}
}

// modesClient is a server of 2026-11-29 (restate: acquire answers carry
// modes_restate and POST /auth/sessions/modes exists) or an older one.
type modesClient struct {
	restate  bool
	modesErr error
	requests []string
	bodies   []map[string]any
}

func (m *modesClient) JSON(_ context.Context, _ string, path string, in, out any, _ int) error {
	body, _ := in.(map[string]any)
	m.requests = append(m.requests, path)
	m.bodies = append(m.bodies, body)
	switch path {
	case "/auth/sessions":
		*out.(*LeaseResponse) = LeaseResponse{AccountID: 3, SessionID: body["session_id"].(string), VerificationState: "verified",
			Auth: json.RawMessage(`{"tokens":{"access_token":"test"}}`), CanonicalDigest: "digest", ModesRestate: m.restate}
	case "/auth/sessions/modes":
		if m.modesErr != nil {
			return m.modesErr
		}
		if target, ok := out.(*struct {
			SessionID   string   `json:"session_id"`
			SwitchModes []string `json:"switch_modes"`
		}); ok {
			target.SessionID = body["session_id"].(string)
		}
	}
	return nil
}

func (m *modesClient) last(path string) map[string]any {
	for i := len(m.requests) - 1; i >= 0; i-- {
		if m.requests[i] == path {
			return m.bodies[i]
		}
	}
	return nil
}

func startModesLease(t *testing.T, engine string, modes []string, client *modesClient) (*Context, func()) {
	t.Helper()
	c := Load(engine, filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.Capable, c.SwitchModes = true, modes
	stop, _, err := c.Start(context.Background(), client, false, func(json.RawMessage, string, bool) (bool, error) { return true, nil })
	if err != nil {
		t.Fatal(err)
	}
	return c, stop
}

// cxx 0.9.223: a launch that will state its modes once its supervisor runs
// acquires with `switch_modes_pending: true` and never with switch_modes
// (api/test/integration/provider-accounts/live-switch-gate.test.ts); Claude,
// whose scopes always switch live, sends neither.
func TestAcquireAnnouncesPendingModesForACapableLaunch(t *testing.T) {
	for _, engine := range []string{"codex", "grok", "kimi"} {
		client := &modesClient{restate: true}
		c, stop := startModesLease(t, engine, []string{SwitchModeRestart}, client)
		body := client.last("/auth/sessions")
		if body["switch_modes_pending"] != true {
			t.Fatalf("%s acquire: %v", engine, body)
		}
		if _, ok := body["switch_modes"]; ok {
			t.Fatalf("%s acquire sent modes and pending: %v", engine, body)
		}
		c.mu.Lock()
		pending := c.modesPending
		c.mu.Unlock()
		if !pending {
			t.Fatalf("%s: a pending lease the server took is not remembered", engine)
		}
		stop()
	}
	client := &modesClient{restate: true}
	_, stop := startModesLease(t, "claude", nil, client)
	defer stop()
	body := client.last("/auth/sessions")
	if _, ok := body["switch_modes_pending"]; ok {
		t.Fatalf("claude acquire: %v", body)
	}
	if _, ok := body["switch_modes"]; ok {
		t.Fatalf("claude acquire: %v", body)
	}
}

// With modes_restate the armed modes go to POST /auth/sessions/modes
// `{engine, session_id, switch_modes}`, never a repeat acquire; a launch that
// ends up arming nothing clears its pending lease with an empty statement.
func TestModesAreRestatedWithoutARepeatAcquire(t *testing.T) {
	client := &modesClient{restate: true}
	c, stop := startModesLease(t, "grok", []string{SwitchModeLive}, client)
	defer stop()
	acquires := len(client.requests)
	if err := c.ArmSwitch(context.Background(), client, []string{SwitchModeLive}); err != nil {
		t.Fatal(err)
	}
	if got := client.requests[acquires:]; len(got) != 1 || got[0] != "/auth/sessions/modes" {
		t.Fatalf("restatement requests: %v", got)
	}
	body := client.last("/auth/sessions/modes")
	if len(body) != 3 || body["engine"] != "grok" || body["session_id"] != c.SessionID {
		t.Fatalf("modes body: %v", body)
	}
	if modes, _ := body["switch_modes"].([]string); len(modes) != 1 || modes[0] != SwitchModeLive {
		t.Fatalf("modes body: %v", body)
	}
	if got := c.StatedModes(); len(got) != 1 || got[0] != SwitchModeLive {
		t.Fatalf("stated: %v", got)
	}
	// Unchanged modes: nothing is sent again.
	_ = c.Heartbeat(context.Background(), client)
	if client.requests[len(client.requests)-1] != "/auth/sessions/heartbeat" {
		t.Fatalf("an unchanged statement was repeated: %v", client.requests)
	}

	// A launch whose supervisor never arms tells the server at once.
	client = &modesClient{restate: true}
	c2, stop2 := startModesLease(t, "kimi", []string{SwitchModeRestart}, client)
	defer stop2()
	StartArmedSupervisor[int](context.Background(), c2, client, &fakeSupervisorPool{}, NoSwitchAdapter[int]{}, nil)()
	body = client.last("/auth/sessions/modes")
	if body == nil || len(body) != 2 || body["engine"] != "kimi" || body["session_id"] != c2.SessionID {
		t.Fatalf("settling a pending lease: %v (%v)", body, client.requests)
	}
	// A later re-reservation is no longer pending.
	re := map[string]any{}
	if _, pending := c2.addSwitchModes(re); pending || len(re) != 0 {
		t.Fatalf("a settled launch announced pending again: %v", re)
	}
}

// An older server (no modes_restate) ignores switch_modes_pending and gets
// the repeat acquire of before; a server that loses the route falls back to
// it; a lease the server no longer has is re-reserved by a heartbeat.
func TestModesRestatementOnOlderServers(t *testing.T) {
	client := &modesClient{}
	c, stop := startModesLease(t, "codex", []string{SwitchModeRestart}, client)
	defer stop()
	c.mu.Lock()
	pending := c.modesPending
	c.mu.Unlock()
	if pending {
		t.Fatal("an older server cannot hold a pending lease")
	}
	acquires := len(client.requests)
	if err := c.ArmSwitch(context.Background(), client, []string{SwitchModeRestart}); err != nil {
		t.Fatal(err)
	}
	if got := client.requests[acquires:]; len(got) != 1 || got[0] != "/auth/sessions" {
		t.Fatalf("older server restatement: %v", got)
	}

	client = &modesClient{restate: true, modesErr: adoptedErr{404, "Route not found"}}
	c, stop = startModesLease(t, "codex", []string{SwitchModeRestart}, client)
	defer stop()
	acquires = len(client.requests)
	if err := c.ArmSwitch(context.Background(), client, []string{SwitchModeRestart}); err != nil {
		t.Fatal(err)
	}
	if got := client.requests[acquires:]; len(got) != 2 || got[0] != "/auth/sessions/modes" || got[1] != "/auth/sessions" {
		t.Fatalf("route gone: %v", got)
	}

	client = &modesClient{restate: true, modesErr: adoptedErr{404, "Provider session not found"}}
	c, stop = startModesLease(t, "codex", []string{SwitchModeRestart}, client)
	defer stop()
	acquires = len(client.requests)
	if err := c.ArmSwitch(context.Background(), client, []string{SwitchModeRestart}); err == nil {
		t.Fatal("an unknown lease was recorded as stated")
	}
	if got := client.requests[acquires:]; len(got) < 2 || got[0] != "/auth/sessions/modes" || got[1] != "/auth/sessions/heartbeat" {
		t.Fatalf("unknown lease: %v", got)
	}
}
