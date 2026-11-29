package agentbus

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// C3: one transient failure of the activity POST must not lose the Codex
// quota refusal. The real queue reads the failed turn once; the receiver
// keeps the report under one observation id until a 2xx, also after a newer
// turn replaced the failed one as the newest.
func TestCodexQuotaReportSurvivesATransientFailure(t *testing.T) {
	var turn atomic.Value
	turn.Store(map[string]any{"id": "seed", "status": "completed"})
	socket := codexTurnServer(t, &turn)
	q, err := openNativeQueue(context.Background(), socket)
	if err != nil {
		t.Fatal(err)
	}
	defer q.close()
	q.thread = "native"
	turn.Store(usageLimitTurn("limit", time.Now()))
	var (
		mu    sync.Mutex
		posts []map[string]any
		ids   []string
		acked int
	)
	client := &sessionClient{id: "session", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		status, answer := 200, `{}`
		if strings.HasSuffix(req.URL.Path, "/watchdog/activity") {
			var body map[string]any
			_ = json.NewDecoder(req.Body).Decode(&body)
			mu.Lock()
			posts = append(posts, body)
			ids = append(ids, req.Header.Get(agentportal.WatchdogObservationHeader))
			if len(posts) == 1 {
				status, answer = 503, `{"error":{"code":"service_unavailable","message":"upstream restarting"}}`
			} else {
				acked++
			}
			mu.Unlock()
		}
		return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(answer))}, nil
	})}}
	receiver := &autoReceiver{client: client, tracker: newChannelTracker(client), queue: q, capacityContinueEnabled: func() bool { return false }}
	if err := receiver.observeFailure(context.Background(), "native"); err != nil {
		t.Fatal(err)
	}
	if q.lastWatchdogTurn != "" {
		t.Fatalf("dedupe advanced without an acknowledgement: %q", q.lastWatchdogTurn)
	}
	// The next beat finds a newer, completed turn: the failed one is no
	// longer visible, its report still goes out.
	turn.Store(map[string]any{"id": "next", "status": "completed"})
	for beat := 0; beat < 2; beat++ {
		if err := receiver.observeFailure(context.Background(), "native"); err != nil {
			t.Fatal(err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if len(posts) != 2 || acked != 1 {
		t.Fatalf("posts=%d acknowledged=%d: %v", len(posts), acked, posts)
	}
	for i, body := range posts {
		if body["failure"] != "capacity" || body["quota_limit"] != true || body["native_session_id"] != "native" {
			t.Fatalf("report %d lost its evidence: %v", i, body)
		}
		if _, leaked := body["observation_id"]; leaked {
			t.Fatalf("strict activity body got an unknown field: %v", body)
		}
	}
	if ids[0] == "" || ids[0] != ids[1] || ids[0] != agentportal.WatchdogObservationID("codex-turn", "codex", "native", "limit") {
		t.Fatalf("observation identity not stable: %v", ids)
	}
	if q.lastWatchdogTurn != "limit" || len(receiver.watchdogReports) != 0 {
		t.Fatalf("acknowledged report not settled: turn=%q pending=%d", q.lastWatchdogTurn, len(receiver.watchdogReports))
	}
}

type observationUpstream struct {
	mu         sync.Mutex
	failing    int // activity answers 503 this many times; -1 always
	activities []map[string]any
	finishes   []map[string]any
}

func (u *observationUpstream) serve(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	switch {
	case r.URL.Path == "/host/agent-sessions":
		_ = json.NewEncoder(w).Encode(map[string]any{"enabled": true, "session_id": body["session_id"], "bridge_token": body["bridge_token"]})
		return
	case strings.HasSuffix(r.URL.Path, "/watchdog/activity"):
		u.mu.Lock()
		u.activities = append(u.activities, body)
		fail := u.failing != 0
		if u.failing > 0 {
			u.failing--
		}
		u.mu.Unlock()
		if fail {
			w.WriteHeader(503)
			_, _ = io.WriteString(w, `{"error":{"code":"service_unavailable","message":"upstream restarting"}}`)
			return
		}
	case strings.HasSuffix(r.URL.Path, "/finish"):
		u.mu.Lock()
		u.finishes = append(u.finishes, body)
		u.mu.Unlock()
	}
	_, _ = w.Write([]byte(`{}`))
}

func (u *observationUpstream) snapshot() ([]map[string]any, []map[string]any) {
	u.mu.Lock()
	defer u.mu.Unlock()
	return append([]map[string]any(nil), u.activities...), append([]map[string]any(nil), u.finishes...)
}

// hookQuotaPayload is a root-session StopFailure that each engine's hook
// classifies as its account's quota, with the provider's reset in it.
func hookQuotaPayload(engine, nativeID string, reset int64) string {
	var payload map[string]any
	switch engine {
	case "claude":
		payload = map[string]any{"error": "rate_limit", "error_details": fmt.Sprintf("Claude AI usage limit reached|%d", reset)}
	case "grok":
		payload = map[string]any{"error": "rate_limit", "error_details": fmt.Sprintf("You ran out of credits. Usage limit reached|%d", reset)}
	case "kimi":
		payload = map[string]any{"error_type": "APIProviderQuotaExhaustedError", "error_message": fmt.Sprintf("quota limit reached|%d", reset)}
	}
	payload["hook_event_name"], payload["session_id"] = "StopFailure", nativeID
	raw, _ := json.Marshal(payload)
	return string(raw)
}

func startObservationConnection(t *testing.T, engine string, upstream *observationUpstream) *agentportal.ConnectionRuntime {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(upstream.serve))
	t.Cleanup(server.Close)
	cfg := &config.Config{Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "host-key"}, AgentMessaging: config.AgentMessaging{Enabled: true, ReceiverEnabled: true}}
	runtime, err := agentportal.StartConnection(context.Background(), cfg, agentportal.StartInput{Engine: engine, InvocationKind: "interactive"})
	if err != nil {
		t.Fatal(err)
	}
	pool := accountpool.Load(engine, filepath.Join(t.TempDir(), "auth.json"), server.URL)
	pool.AccountID, pool.BindingGeneration = 7, 3
	runtime.SetAccountHandler(agentportal.NewAccountHandler(agentportal.AccountTools{Engine: engine, Pool: pool}))
	return runtime
}

func spooledObservations(t *testing.T) []string {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(os.Getenv("HOME"), ".cxx", "receipts", "*", "watchdog-observations", "*", "*.json"))
	if err != nil {
		t.Fatal(err)
	}
	return files
}

func hookNativeID(engine string) string {
	if engine == "kimi" {
		return "session_0f9e4d4c-7a7b-4f43-9c39-3e5d1f0c2a11"
	}
	return "0f9e4d4c-7a7b-4f43-9c39-3e5d1f0c2a11"
}

// H1: the hook process exits after one POST. The broker persisted the
// observation first and replays it once the upstream answers again.
func TestHookQuotaObservationIsReplayedAfterUpstreamFailure(t *testing.T) {
	for _, engine := range []string{"claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			testhome.Isolate(t)
			upstream := &observationUpstream{failing: 1}
			runtime := startObservationConnection(t, engine, upstream)
			defer runtime.Close("completed", "done")
			reset := time.Now().Add(2 * time.Hour).Unix()
			nativeID := hookNativeID(engine)
			payload := hookQuotaPayload(engine, nativeID, reset)
			if err := reportWatchdogEvent(strings.NewReader(payload)); err != nil {
				t.Fatal(err)
			}
			files := spooledObservations(t)
			if len(files) != 1 {
				t.Fatalf("observation not persisted: %v", files)
			}
			var input map[string]any
			_ = json.Unmarshal([]byte(payload), &input)
			if want := hookObservationID(input, []byte(payload), nativeID) + ".json"; filepath.Base(files[0]) != want {
				t.Fatalf("hook observation identity not kept: %s, want %s", filepath.Base(files[0]), want)
			}
			info, err := os.Stat(files[0])
			if err != nil || info.Mode().Perm() != 0o600 {
				t.Fatalf("spool mode %v %v", info, err)
			}
			raw, _ := os.ReadFile(files[0])
			var stored map[string]any
			_ = json.Unmarshal(raw, &stored)
			if stored["account_id"] != float64(7) || stored["binding_generation"] != float64(3) || stored["quota_limit"] != true || stored["engine"] != engine {
				t.Fatalf("spooled observation lost its binding or evidence: %s", raw)
			}
			deadline := time.Now().Add(10 * time.Second)
			for {
				activities, _ := upstream.snapshot()
				if len(activities) >= 2 || time.Now().After(deadline) {
					break
				}
				time.Sleep(20 * time.Millisecond)
			}
			time.Sleep(200 * time.Millisecond)
			activities, _ := upstream.snapshot()
			if len(activities) != 2 {
				t.Fatalf("reports=%d, want the failed one and one replay: %v", len(activities), activities)
			}
			for _, body := range activities {
				retry, err := time.Parse(time.RFC3339Nano, fmt.Sprint(body["retry_not_before"]))
				if body["failure"] != "capacity" || body["quota_limit"] != true || body["native_session_id"] != nativeID || err != nil || retry.Before(time.Unix(reset, 0)) {
					t.Fatalf("replay lost evidence: %v", body)
				}
			}
			if left := spooledObservations(t); len(left) != 0 {
				t.Fatalf("acknowledged observation still spooled: %v", left)
			}
		})
	}
}

// H1: a report that never got through is what Finish carries, with quota
// bit, reset and the binding the turn ran on, not a bare classification.
func TestFinishCarriesTheUnacknowledgedHookObservation(t *testing.T) {
	for _, engine := range []string{"claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			testhome.Isolate(t)
			upstream := &observationUpstream{failing: -1}
			runtime := startObservationConnection(t, engine, upstream)
			reset := time.Now().Add(2 * time.Hour).Unix()
			nativeID := hookNativeID(engine)
			// SessionStart names the native session to the broker, which then
			// retains the cause of its failure for Finish.
			client, err := sessionClientFromEnv(time.Second)
			if err != nil {
				t.Fatal(err)
			}
			if err := client.sessionPost(context.Background(), "receiver/native", map[string]any{"native_session_id": nativeID}, nil); err != nil {
				t.Fatal(err)
			}
			if err := reportWatchdogEvent(strings.NewReader(hookQuotaPayload(engine, nativeID, reset))); err != nil {
				t.Fatal(err)
			}
			if err := runtime.Close("failed", "native exited"); err != nil {
				t.Fatal(err)
			}
			activities, finishes := upstream.snapshot()
			if len(finishes) != 1 || len(activities) < 2 {
				t.Fatalf("finishes=%d reports=%d", len(finishes), len(activities))
			}
			observation, _ := finishes[0]["watchdog_observation"].(map[string]any)
			retry, err := time.Parse(time.RFC3339Nano, fmt.Sprint(observation["retry_not_before"]))
			if finishes[0]["watchdog_failure"] != "capacity" || observation["failure"] != "capacity" || observation["quota_limit"] != true ||
				observation["account_id"] != float64(7) || observation["binding_generation"] != float64(3) || observation["native_session_id"] != nativeID ||
				observation["engine"] != engine || err != nil || retry.Before(time.Unix(reset, 0)) {
				t.Fatalf("finish carried a stripped observation: %v", finishes[0])
			}
			if id, _ := observation["observation_id"].(string); len(id) != 32 {
				t.Fatalf("observation identity missing: %v", observation)
			}
			if left := spooledObservations(t); len(left) != 0 {
				t.Fatalf("finished session kept its spool: %v", left)
			}
		})
	}
}
