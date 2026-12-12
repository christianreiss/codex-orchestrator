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
	// features: the server of 2026-11-29 (registration capabilities and
	// snapshots carry failure_account_v1 / watchdog_observation_v1);
	// false: an older one, whose strict activity schema refuses them.
	features bool
	probes   int
}

func (u *observationUpstream) serve(w http.ResponseWriter, r *http.Request) {
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	switch {
	case r.URL.Path == "/host/agent-sessions":
		answer := map[string]any{"enabled": true, "session_id": body["session_id"], "bridge_token": body["bridge_token"]}
		if u.features {
			answer["capabilities"] = map[string]any{"portal": false, "agent_messaging": true, "watchdog_observation_v1": true}
		}
		_ = json.NewEncoder(w).Encode(answer)
		return
	case strings.HasSuffix(r.URL.Path, "/agent-messaging/watchdog/get"):
		u.mu.Lock()
		u.probes++
		u.mu.Unlock()
		snapshot := map[string]any{"server_time": time.Now().UTC().Format(time.RFC3339Nano), "watchdog": nil, "progress_timeout_seconds": nil, "terminate_requested": false, "binding_generation": 0}
		if u.features {
			snapshot["failure_account_v1"], snapshot["watchdog_observation_v1"] = true, true
		}
		_ = json.NewEncoder(w).Encode(snapshot)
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
	runtime, _ := startObservationConnectionPool(t, engine, upstream)
	return runtime
}

func startObservationConnectionPool(t *testing.T, engine string, upstream *observationUpstream) (*agentportal.ConnectionRuntime, *accountpool.Context) {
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
	return runtime, pool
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
			upstream := &observationUpstream{failing: -1, features: true}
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
			// The server maps it to the activity report it stands for
			// (finishObservationReport): the failed turn's own progress time.
			if _, err := time.Parse(time.RFC3339Nano, fmt.Sprint(observation["last_progress_at"])); err != nil {
				t.Fatalf("observation without last_progress_at: %v", observation)
			}
			if left := spooledObservations(t); len(left) != 0 {
				t.Fatalf("finished session kept its spool: %v", left)
			}
		})
	}
}

// serverActivityKeys is the strict schema of POST
// /host/agent-sessions/:id/watchdog/activity (api/src/services/watchdogs.ts
// applyActivity, server 2026-11-29); an older server's lacks the last three.
var serverActivityKeys = map[string]bool{"last_progress_at": true, "failure": true, "native_session_id": true, "retry_not_before": true,
	"quota_limit": true, "termination_unconfirmed": true, "account_id": true, "binding_generation": true, "observation_id": true}

func waitActivities(t *testing.T, upstream *observationUpstream, n int) []map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		activities, _ := upstream.snapshot()
		if len(activities) >= n || time.Now().After(deadline) {
			return activities
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// cxx 0.9.223: a server that advertises failure_account_v1 and
// watchdog_observation_v1 gets every failure report stamped with the run it
// failed on and its observation id (the hook's identity), the exact shape of
// api/test/quota-continue.test.ts; an older server keeps the legacy body,
// which its strict schema takes.
func TestHookFailureReportShapeFollowsTheServerFeatures(t *testing.T) {
	for _, engine := range []string{"claude", "grok", "kimi"} {
		for _, features := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/features=%v", engine, features), func(t *testing.T) {
				testhome.Isolate(t)
				upstream := &observationUpstream{features: features}
				runtime := startObservationConnection(t, engine, upstream)
				defer runtime.Close("completed", "done")
				nativeID := hookNativeID(engine)
				payload := hookQuotaPayload(engine, nativeID, time.Now().Add(time.Hour).Unix())
				if err := reportWatchdogEvent(strings.NewReader(payload)); err != nil {
					t.Fatal(err)
				}
				activities := waitActivities(t, upstream, 1)
				if len(activities) != 1 {
					t.Fatalf("reports: %v", activities)
				}
				body := activities[0]
				for key := range body {
					if !serverActivityKeys[key] {
						t.Fatalf("activity body has a key the server refuses: %q in %v", key, body)
					}
				}
				var input map[string]any
				_ = json.Unmarshal([]byte(payload), &input)
				if features {
					if body["observation_id"] != hookObservationID(input, []byte(payload), nativeID) || body["account_id"] != float64(7) || body["binding_generation"] != float64(3) {
						t.Fatalf("stamped report expected: %v", body)
					}
				} else {
					for _, key := range []string{"observation_id", "account_id", "binding_generation"} {
						if _, sent := body[key]; sent {
							t.Fatalf("an older server got %q: %v", key, body)
						}
					}
				}
				if body["failure"] != "capacity" || body["quota_limit"] != true {
					t.Fatalf("evidence lost: %v", body)
				}
			})
		}
	}
}

// A login the provider rejected during a turn (Claude Code StopFailure
// `authentication_failed`; Grok's hooks share the classifier) is `auth` for
// a server with failure_account_v1, on the report and on Finish, and the
// `blocked` it always was for an older one, whose enums refuse `auth`.
func TestRejectedLoginReportsAuthOnlyToAServerThatTakesIt(t *testing.T) {
	for _, engine := range []string{"claude", "grok"} {
		for _, features := range []bool{true, false} {
			t.Run(fmt.Sprintf("%s/features=%v", engine, features), func(t *testing.T) {
				testhome.Isolate(t)
				upstream := &observationUpstream{features: features}
				runtime := startObservationConnection(t, engine, upstream)
				nativeID := hookNativeID(engine)
				client, err := sessionClientFromEnv(time.Second)
				if err != nil {
					t.Fatal(err)
				}
				if err := client.sessionPost(context.Background(), "receiver/native", map[string]any{"native_session_id": nativeID}, nil); err != nil {
					t.Fatal(err)
				}
				raw, _ := json.Marshal(map[string]any{"hook_event_name": "StopFailure", "session_id": nativeID, "error": "authentication_failed", "error_details": "OAuth token has expired"})
				if err := reportWatchdogEvent(strings.NewReader(string(raw))); err != nil {
					t.Fatal(err)
				}
				activities := waitActivities(t, upstream, 1)
				if err := runtime.Close("failed", "native exited"); err != nil {
					t.Fatal(err)
				}
				_, finishes := upstream.snapshot()
				want := "blocked"
				if features {
					want = "auth"
				}
				if len(activities) != 1 || activities[0]["failure"] != want {
					t.Fatalf("report: %v, want failure %q", activities, want)
				}
				if len(finishes) != 1 || finishes[0]["watchdog_failure"] != want {
					t.Fatalf("finish: %v, want watchdog_failure %q", finishes, want)
				}
				if _, carried := finishes[0]["watchdog_observation"]; carried {
					t.Fatalf("an acknowledged report was carried again: %v", finishes[0])
				}
			})
		}
	}
}

// A report that failed, then a switch, then the replay: a server with
// failure_account_v1 attributes the stamped replay to the account it names
// (or to the previous one), so it is sent with the old binding; an older
// server would charge the new account, so the replay is dropped there.
func TestReplayAfterASwitchIsSentStampedOnlyToAServerThatAttributesIt(t *testing.T) {
	for _, features := range []bool{true, false} {
		t.Run(fmt.Sprintf("features=%v", features), func(t *testing.T) {
			testhome.Isolate(t)
			upstream := &observationUpstream{failing: 1, features: features}
			runtime, pool := startObservationConnectionPool(t, "claude", upstream)
			defer runtime.Close("completed", "done")
			nativeID := hookNativeID("claude")
			// The first report meets the 503; the binding moves before the replay.
			if err := reportWatchdogEvent(strings.NewReader(hookQuotaPayload("claude", nativeID, time.Now().Add(time.Hour).Unix()))); err != nil {
				t.Fatal(err)
			}
			if spooled := spooledObservations(t); len(spooled) != 1 {
				t.Fatalf("failed report not spooled: %v", spooled)
			}
			generation := int64(4)
			if _, _, err := pool.ApplySwitch(&accountpool.LeaseResponse{AccountID: 8, BindingGeneration: &generation}); err != nil {
				t.Fatal(err)
			}
			if features {
				waitActivities(t, upstream, 2)
			} else {
				// Dropping the report is what takes it out of the spool.
				for deadline := time.Now().Add(10 * time.Second); len(spooledObservations(t)) != 0; time.Sleep(20 * time.Millisecond) {
					if time.Now().After(deadline) {
						t.Fatal("the replay never settled the report")
					}
				}
			}
			time.Sleep(300 * time.Millisecond)
			activities, _ := upstream.snapshot()
			if !features {
				if len(activities) != 1 {
					t.Fatalf("an older server got the replay of a moved binding: %v", activities)
				}
				return
			}
			if len(activities) != 2 {
				t.Fatalf("reports: %v", activities)
			}
			replay := activities[1]
			if replay["account_id"] != float64(7) || replay["binding_generation"] != float64(3) || replay["observation_id"] != activities[0]["observation_id"] {
				t.Fatalf("replay not stamped with the run it failed on: %v", replay)
			}
			if left := spooledObservations(t); len(left) != 0 {
				t.Fatalf("acknowledged observation still spooled: %v", left)
			}
		})
	}
}

// An older server strips watchdog_observation unread; it is not sent there.
func TestFinishCarriesNoObservationToAnOlderServer(t *testing.T) {
	testhome.Isolate(t)
	upstream := &observationUpstream{failing: -1}
	runtime := startObservationConnection(t, "claude", upstream)
	nativeID := hookNativeID("claude")
	client, err := sessionClientFromEnv(time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.sessionPost(context.Background(), "receiver/native", map[string]any{"native_session_id": nativeID}, nil); err != nil {
		t.Fatal(err)
	}
	if err := reportWatchdogEvent(strings.NewReader(hookQuotaPayload("claude", nativeID, time.Now().Add(time.Hour).Unix()))); err != nil {
		t.Fatal(err)
	}
	if err := runtime.Close("failed", "native exited"); err != nil {
		t.Fatal(err)
	}
	_, finishes := upstream.snapshot()
	if len(finishes) != 1 || finishes[0]["watchdog_failure"] != "capacity" {
		t.Fatalf("finishes: %v", finishes)
	}
	if _, carried := finishes[0]["watchdog_observation"]; carried {
		t.Fatalf("an older server got watchdog_observation: %v", finishes[0])
	}
}
