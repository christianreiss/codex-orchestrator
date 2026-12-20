package accountpool

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountgate"
)

// modelClient is a concurrency-safe fake server: acquires answer lease (with
// the request's session id), heartbeats answer beats in order (the last one
// repeats), a 404 heartbeat makes the launch re-reserve.
type modelClient struct {
	mu         sync.Mutex
	lease      string
	beats      []string
	beatErr    error
	acquireErr error
	requests   []string
	bodies     []map[string]any
}

func (m *modelClient) JSON(_ context.Context, _ string, path string, in any, out any, _ int) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	body, _ := in.(map[string]any)
	copied := make(map[string]any, len(body))
	for k, v := range body {
		copied[k] = v
	}
	m.requests = append(m.requests, path)
	m.bodies = append(m.bodies, copied)
	switch path {
	case "/auth/sessions":
		if m.acquireErr != nil {
			return m.acquireErr
		}
		var doc map[string]any
		_ = json.Unmarshal([]byte(m.lease), &doc)
		doc["session_id"] = body["session_id"]
		raw, _ := json.Marshal(doc)
		return json.Unmarshal(raw, out)
	case "/auth/sessions/heartbeat":
		if m.beatErr != nil {
			return m.beatErr
		}
		if len(m.beats) == 0 || out == nil {
			return nil
		}
		raw := m.beats[0]
		if len(m.beats) > 1 {
			m.beats = m.beats[1:]
		}
		return json.Unmarshal([]byte(raw), out)
	}
	return nil
}

// sent returns the bodies sent to path.
func (m *modelClient) sent(path string) []map[string]any {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []map[string]any
	for i, p := range m.requests {
		if p == path {
			out = append(out, m.bodies[i])
		}
	}
	return out
}

const plainLease = `{"account_id":7,"account_label":"seven","verification_state":"verified","auth":{"claudeAiOauth":{"accessToken":"t"}},"canonical_digest":"d","binding_generation":1}`

func startModelLease(t *testing.T, engine, launchModel string, client *modelClient) (*Context, *LeaseResponse) {
	t.Helper()
	c := Load(engine, filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.Capable = true
	c.SetLaunchModel(launchModel)
	stop, lease, err := c.Start(context.Background(), client, false, func(json.RawMessage, string, bool) (bool, error) { return true, nil })
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(stop)
	return c, lease
}

// Every acquire of a Claude lease names the launch model (the launch, the
// repeat acquire of a restatement, a heartbeat's re-reservation), and every
// heartbeat the model the session runs on. Other engines send neither.
func TestLeaseBodiesNameTheModelForClaudeOnly(t *testing.T) {
	for _, engine := range []string{"claude", "codex", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			client := &modelClient{lease: plainLease}
			c, _ := startModelLease(t, engine, "mythos", client)
			want := func(body map[string]any, what string) {
				t.Helper()
				model, sent := body["model"]
				if engine != "claude" {
					if sent {
						t.Fatalf("%s carries a model for %s: %v", what, engine, body)
					}
					return
				}
				if model != "mythos" {
					t.Fatalf("%s model = %v, want the launch model: %v", what, model, body)
				}
			}
			want(client.sent("/auth/sessions")[0], "launch acquire")
			if err := c.Heartbeat(context.Background(), client); err != nil {
				t.Fatal(err)
			}
			want(client.sent("/auth/sessions/heartbeat")[0], "heartbeat")
			// An older server without POST /auth/sessions/modes gets the
			// lease's acquire again: the launch model goes with it.
			if err := c.ArmSwitch(context.Background(), client, []string{SwitchModeLive}); err != nil {
				t.Fatal(err)
			}
			acquires := client.sent("/auth/sessions")
			if len(acquires) != 2 {
				t.Fatalf("restatement acquires: %d", len(acquires))
			}
			want(acquires[1], "restatement acquire")
			// A reaped lease is re-reserved with the launch model.
			client.mu.Lock()
			client.beatErr = statusError(404)
			client.mu.Unlock()
			_ = c.Heartbeat(context.Background(), client)
			acquires = client.sent("/auth/sessions")
			want(acquires[len(acquires)-1], "re-reservation")
		})
	}
}

// Without a launch model and without model.json nothing is sent.
func TestHeartbeatOmitsUnknownModel(t *testing.T) {
	client := &modelClient{lease: plainLease}
	c, _ := startModelLease(t, "claude", "", client)
	if _, sent := client.sent("/auth/sessions")[0]["model"]; sent {
		t.Fatal("acquire named an unknown model")
	}
	_ = c.Heartbeat(context.Background(), client)
	if _, sent := client.sent("/auth/sessions/heartbeat")[0]["model"]; sent {
		t.Fatal("heartbeat named an unknown model")
	}
}

// The heartbeat names what the session's hooks or statusline recorded, and a
// change is reported at once instead of at the next regular beat.
func TestModelChangeIsReportedAtOnce(t *testing.T) {
	old := modelWatchEvery
	modelWatchEvery = 10 * time.Millisecond
	t.Cleanup(func() { modelWatchEvery = old })
	client := &modelClient{lease: plainLease, beats: []string{`{"account_id":7,"binding_generation":1}`}}
	c, _ := startModelLease(t, "claude", "claude-opus-5-5", client)
	time.Sleep(60 * time.Millisecond)
	if beats := client.sent("/auth/sessions/heartbeat"); len(beats) != 0 {
		t.Fatalf("heartbeat for the model the acquire already named: %v", beats)
	}
	if err := accountgate.WriteModel(c.GateDir(), accountgate.ModelRecord{Model: "claude-mythos-5-2", Session: "s1", Event: "PostModelSwitch"}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for len(client.sent("/auth/sessions/heartbeat")) == 0 && time.Now().Before(deadline) {
		time.Sleep(5 * time.Millisecond)
	}
	beats := client.sent("/auth/sessions/heartbeat")
	if len(beats) == 0 || beats[0]["model"] != "claude-mythos-5-2" {
		t.Fatalf("model change heartbeat = %v", beats)
	}
	// Unchanged: no further beats from the watcher.
	time.Sleep(60 * time.Millisecond)
	if again := client.sent("/auth/sessions/heartbeat"); len(again) != 1 {
		t.Fatalf("watcher repeated an unchanged model: %d beats", len(again))
	}
	if c.CurrentModel() != "claude-mythos-5-2" {
		t.Fatalf("current model = %q", c.CurrentModel())
	}
}

// A restatement's repeat acquire rewrites the lease row: it names the model
// the session runs on now, not the launch model, so a reported switch stays.
// A model id the server would refuse (over 128 characters) is never sent.
func TestRestatementKeepsTheReportedModelAndLongIDsAreDropped(t *testing.T) {
	client := &modelClient{lease: plainLease}
	c, _ := startModelLease(t, "claude", "claude-opus-5-5", client)
	if err := accountgate.WriteModel(c.GateDir(), accountgate.ModelRecord{Model: "claude-mythos-5-2", Session: "s1", Event: "PostModelSwitch"}); err != nil {
		t.Fatal(err)
	}
	if err := c.ArmSwitch(context.Background(), client, []string{SwitchModeLive}); err != nil {
		t.Fatal(err)
	}
	acquires := client.sent("/auth/sessions")
	if len(acquires) != 2 || acquires[1]["model"] != "claude-mythos-5-2" {
		t.Fatalf("restatement acquire = %v", acquires)
	}
	long := make([]byte, 129)
	for i := range long {
		long[i] = 'm'
	}
	if err := accountgate.WriteModel(c.GateDir(), accountgate.ModelRecord{Model: string(long), Session: "s1", Event: "statusline"}); err != nil {
		t.Fatal(err)
	}
	if got := c.CurrentModel(); got != "claude-opus-5-5" {
		t.Fatalf("current model with an overlong id = %q, want the launch model", got)
	}
	c.SetLaunchModel(string(long))
	if got := c.CurrentModel(); got != "" {
		t.Fatalf("overlong launch model kept: %q", got)
	}
}

// model_access is read from acquire and heartbeat answers; an older server
// sends none and nothing waits.
func TestModelAccessFromAnswers(t *testing.T) {
	client := &modelClient{lease: plainLease}
	c, lease := startModelLease(t, "claude", "claude-opus-5-5", client)
	if lease.ModelAccess != nil || lease.ModelAccess.SwitchBeforeLaunch() || c.ModelAccess() != nil || c.ModelAccessLanded() {
		t.Fatalf("an older server's lease reads as model access: %+v", lease.ModelAccess)
	}
	client = &modelClient{lease: `{"account_id":7,"verification_state":"verified","auth":{"t":1},"canonical_digest":"d","binding_generation":1,"model_access":{"required":"mythos","satisfied":false,"switch_requested":true}}`}
	c, lease = startModelLease(t, "claude", "mythos", client)
	if !lease.ModelAccess.SwitchBeforeLaunch() || lease.ModelAccess.Required == nil || *lease.ModelAccess.Required != "mythos" {
		t.Fatalf("lease model access = %+v", lease.ModelAccess)
	}
	if access := c.ModelAccess(); access == nil || access.Satisfied || !access.SwitchRequested || c.ModelAccessLanded() {
		t.Fatalf("recorded access = %+v", access)
	}
	// A stale generation's answer is not kept.
	client.beats = []string{`{"account_id":7,"binding_generation":0,"model_access":{"required":"mythos","satisfied":true}}`}
	_ = c.Heartbeat(context.Background(), client)
	if c.ModelAccess().Satisfied {
		t.Fatal("a stale answer satisfied the launch")
	}
	// Satisfied without a switch requested is nothing to wait for.
	if (&ModelAccess{Satisfied: true}).SwitchBeforeLaunch() || (&ModelAccess{SwitchRequested: false}).SwitchBeforeLaunch() {
		t.Fatal("waits without a requested switch")
	}
}

// A sibling commits the move: the heartbeat adopts the new binding and the
// launch may start.
func TestAwaitModelAccessAdoptsTheScopesMove(t *testing.T) {
	client := &modelClient{lease: `{"account_id":7,"verification_state":"verified","auth":{"t":1},"canonical_digest":"d","binding_generation":1,"model_access":{"required":"mythos","satisfied":false,"switch_requested":true}}`}
	c, _ := startModelLease(t, "claude", "mythos", client)
	client.beats = []string{
		`{"account_id":7,"binding_generation":1,"model_access":{"required":"mythos","satisfied":false,"switch_requested":true}}`,
		`{"account_id":9,"account_label":"cvp","binding_generation":2,"account_switch":null,"model_access":{"required":"mythos","satisfied":true,"switch_requested":false}}`,
	}
	if err := c.AwaitModelAccess(context.Background(), client, time.Millisecond, 2*time.Second); err != nil {
		t.Fatal(err)
	}
	if bound, _ := c.Binding(); bound != 9 {
		t.Fatalf("bound account = %d, want the CVP account #9", bound)
	}
	beats := client.sent("/auth/sessions/heartbeat")
	if len(beats) != 2 || beats[0]["model"] != "mythos" {
		t.Fatalf("heartbeats = %v", beats)
	}
}

// With the launch's switcher running, an adopted move marks the credentials
// file as behind its binding (account_switch_run.go). The launch keeps
// waiting until the file holds the CVP account, not just until the server
// says the binding serves the model.
func TestAwaitModelAccessWaitsForTheAdoptedFile(t *testing.T) {
	client := &modelClient{lease: `{"account_id":7,"verification_state":"verified","auth":{"t":1},"canonical_digest":"d","binding_generation":1,"model_access":{"required":"mythos","satisfied":false,"switch_requested":true}}`}
	c, _ := startModelLease(t, "claude", "mythos", client)
	c.OnAdopt(func(a Adoption) { c.MarkRepairFrom(a.PreviousAccountID, false) })
	client.beats = []string{
		`{"account_id":9,"account_label":"cvp","binding_generation":2,"account_switch":null,"model_access":{"required":"mythos","satisfied":true,"switch_requested":false}}`,
	}
	done := make(chan error, 1)
	go func() { done <- c.AwaitModelAccess(context.Background(), client, 5*time.Millisecond, 5*time.Second) }()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if bound, _ := c.Binding(); bound == 9 {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if bound, _ := c.Binding(); bound != 9 || !c.RepairPending() {
		t.Fatalf("binding %d, repair pending %v after the adoption", bound, c.RepairPending())
	}
	select {
	case err := <-done:
		t.Fatalf("launch released with the old login still in the file: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	// The switcher wrote the CVP account's credentials.
	c.ClearRepair()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("launch still waiting after the file followed its binding")
	}
}

// Satisfied on the server is not enough: the credentials file must follow
// the binding (no repair flag) and no switch may still be pending.
func TestAwaitModelAccessWaitsForTheCredentialsFile(t *testing.T) {
	client := &modelClient{lease: plainLease, beats: []string{`{"account_id":7,"binding_generation":1,"model_access":{"required":"mythos","satisfied":true}}`}}
	c, _ := startModelLease(t, "claude", "mythos", client)
	_ = c.Heartbeat(context.Background(), client)
	c.MarkRepairFrom(5, true)
	if c.ModelAccessLanded() {
		t.Fatal("landed with the credentials file behind its binding")
	}
	c.ClearRepair()
	c.mu.Lock()
	c.PendingSwitch = &SwitchDirective{AccountID: 9, BindingGeneration: 1}
	c.mu.Unlock()
	if c.ModelAccessLanded() {
		t.Fatal("landed with a switch pending")
	}
	c.mu.Lock()
	c.PendingSwitch = nil
	c.mu.Unlock()
	if !c.ModelAccessLanded() {
		t.Fatal("did not land on a satisfied, written binding")
	}
	// An answer for another account than this process holds is not landed.
	c.mu.Lock()
	c.modelAccessAccount = 11
	c.mu.Unlock()
	if c.ModelAccessLanded() {
		t.Fatal("landed on an answer for another binding")
	}
}

func TestAwaitModelAccessTimesOut(t *testing.T) {
	client := &modelClient{lease: plainLease, beats: []string{`{"account_id":7,"binding_generation":1,"model_access":{"required":"mythos","satisfied":false,"switch_requested":true}}`}}
	c, _ := startModelLease(t, "claude", "mythos", client)
	started := time.Now()
	err := c.AwaitModelAccess(context.Background(), client, 5*time.Millisecond, 60*time.Millisecond)
	if !errors.Is(err, ErrModelAccessTimeout) {
		t.Fatalf("err = %v", err)
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("timeout took %s", elapsed)
	}
	if len(client.sent("/auth/sessions/heartbeat")) < 2 {
		t.Fatal("did not poll the heartbeat")
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := c.AwaitModelAccess(ctx, client, time.Second, time.Minute); !errors.Is(err, context.Canceled) {
		t.Fatalf("cancelled wait = %v", err)
	}
}

// acquireRefusal is an orchestrator error as the wire client returns it.
type acquireRefusal struct {
	status        int
	code, message string
}

func (r acquireRefusal) Error() string         { return "POST /auth/sessions -> refused" }
func (r acquireRefusal) HTTPStatus() int       { return r.status }
func (r acquireRefusal) ErrorCode() string     { return r.code }
func (r acquireRefusal) ServerMessage() string { return r.message }

// No CVP account has room: the launch gets the server's sentence, nothing
// is retried and no lease exists to release.
func TestMythosRefusalIsFinal(t *testing.T) {
	client := &modelClient{acquireErr: acquireRefusal{409, ModelAccountUnavailableCode, "no enabled CVP-verified Claude account has room"}}
	c := Load("claude", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.Capable = true
	c.SetLaunchModel("mythos")
	_, _, err := c.Start(context.Background(), client, false, func(json.RawMessage, string, bool) (bool, error) {
		t.Fatal("credentials written for a refused launch")
		return false, nil
	})
	message, refused := ModelAccountUnavailable(err)
	if !refused || message != "no enabled CVP-verified Claude account has room" {
		t.Fatalf("acquireRefusal = %q, %v (%v)", message, refused, err)
	}
	if len(client.requests) != 1 || client.requests[0] != "/auth/sessions" {
		t.Fatalf("requests after a final acquireRefusal: %v", client.requests)
	}
	for _, other := range []error{nil, acquireRefusal{409, "account_busy", "x"}, acquireRefusal{503, ModelAccountUnavailableCode, "x"}, errors.New("network")} {
		if _, ok := ModelAccountUnavailable(other); ok {
			t.Fatalf("%v read as the Mythos acquireRefusal", other)
		}
	}
	if message, ok := ModelAccountUnavailable(acquireRefusal{409, ModelAccountUnavailableCode, ""}); !ok || message == "" {
		t.Fatal("a acquireRefusal without a sentence has no message")
	}
}
