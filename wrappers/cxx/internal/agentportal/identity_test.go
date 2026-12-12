package agentportal

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestIdentityConfirmationOverlapsPeerDiscovery(t *testing.T) {
	const uuid = "12345678-1234-4123-8123-123456789abc"
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			// The self response waits for the independent peer request. This
			// proves overlap without a wall-clock speed assertion.
			peersStarted := make(chan struct{})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				switch {
				case strings.HasSuffix(req.URL.Path, "/self"):
					select {
					case <-peersStarted:
					case <-req.Context().Done():
						return
					case <-time.After(2 * time.Second):
						return
					}
					_ = json.NewEncoder(w).Encode(Identity{Version: 1, Name: "Claudia", UUID: uuid, Address: "agent:" + uuid, SessionID: "launch", Engine: engine})
				case strings.HasSuffix(req.URL.Path, "/list"):
					close(peersStarted)
					_, _ = w.Write([]byte(`{"scope":"project","effective_scope":"project","observed_at":"2026-10-15T11:00:00Z","addresses":[],"total":0}`))
				default:
					http.NotFound(w, req)
				}
			}))
			defer server.Close()
			session := &Session{ID: "launch", Engine: engine, LaunchName: "Claudia", BridgeToken: "test-token", BaseURL: server.URL, http: server.Client()}
			runtime := &ConnectionRuntime{session: session, broker: &Broker{}}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			identity, err := runtime.RequireIdentity(ctx, &config.Config{AgentMessaging: config.AgentMessaging{Enabled: true}})
			if err != nil {
				t.Fatal(err)
			}
			if identity.Peers == nil || identity.Peers.Status != "available" || identity.UUID != uuid {
				t.Fatalf("incomplete launch context: %+v", identity)
			}
		})
	}
}

func TestIdentityProviderProcess(t *testing.T) {
	if os.Getenv("CXX_TEST_IDENTITY_PROVIDER") != "1" {
		return
	}
	_ = json.NewEncoder(os.Stdout).Encode(map[string]any{"args": os.Args, "name": os.Getenv(envLaunchName)})
	os.Exit(0)
}

func TestIdentityGateExplainsFailedRegistrationWithoutServerBody(t *testing.T) {
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		t.Run(engine, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusInternalServerError)
				_, _ = w.Write([]byte(`{"code":"server_error","message":"private-fixture-server-body"}`))
			}))
			defer server.Close()
			cfg := &config.Config{Engine: engine, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture"}, AgentMessaging: config.AgentMessaging{Enabled: true}}
			session, registrationErr := Start(context.Background(), cfg, StartInput{Engine: engine})
			if registrationErr == nil || session == nil {
				t.Fatalf("expected retained pending registration: %v", registrationErr)
			}
			runtime := &ConnectionRuntime{session: session, broker: &Broker{}}
			_, err := runtime.RequireIdentity(context.Background(), cfg)
			if err == nil || !strings.Contains(err.Error(), "registration unavailable (HTTP 500)") || !strings.Contains(err.Error(), "native launch refused") {
				t.Fatalf("missing registration failure diagnostic: %v", err)
			}
			if strings.Contains(err.Error(), "private-fixture") {
				t.Fatalf("server body leaked: %v", err)
			}
		})
	}
}

// A 4xx refusal with a known code names the code and the server's reason, so
// a name conflict, a busy address and a stale binding can be told apart.
// Unknown codes, 5xx bodies and URL-bearing text stay hidden.
func TestIdentityGateNamesKnownRegistrationRefusal(t *testing.T) {
	cases := []struct {
		name, body, want, hidden string
		status                   int
	}{
		{"name-conflict", `{"code":"agent_resume_name_conflict","message":"Cannot resume Vivian: the name is\nassigned to another agent"}`, "registration unavailable (HTTP 409: Cannot resume Vivian: the name is assigned to another agent); native launch refused (agent_resume_name_conflict)", "", 409},
		{"stale-binding", `{"error":{"code":"agent_messaging_binding_stale","message":"Binding generation is stale"}}`, "(HTTP 409: Binding generation is stale); native launch refused (agent_messaging_binding_stale)", "", 409},
		{"housekeeping", `{"code":"session_housekeeping_busy","message":"Session housekeeping is in progress"}`, "(HTTP 409: Session housekeeping is in progress); native launch refused; try again in a minute, and if it stays, close running sessions and run: cxx housekeeping run (session_housekeeping_busy)", "", 409},
		{"unknown-code", `{"code":"private_fixture_code","message":"private-fixture-body"}`, "registration unavailable (HTTP 409); native launch refused (api_rejected)", "private-fixture", 409},
		{"url-message", `{"code":"agent_session_conflict","message":"see https://private-fixture/token"}`, "registration unavailable (HTTP 409); native launch refused (agent_session_conflict)", "private-fixture", 409},
	}
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		for _, tc := range cases {
			t.Run(engine+"/"+tc.name, func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					w.Header().Set("Content-Type", "application/json")
					w.WriteHeader(tc.status)
					_, _ = w.Write([]byte(tc.body))
				}))
				defer server.Close()
				cfg := &config.Config{Engine: engine, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture"}, AgentMessaging: config.AgentMessaging{Enabled: true}}
				session, registrationErr := Start(context.Background(), cfg, StartInput{Engine: engine})
				if registrationErr == nil || session != nil {
					t.Fatalf("expected a refused registration: %v", registrationErr)
				}
				runtime := &ConnectionRuntime{startupErr: registrationErr}
				_, err := runtime.RequireIdentity(context.Background(), cfg)
				if err == nil || !strings.Contains(err.Error(), tc.want) {
					t.Fatalf("refusal diagnostic = %v, want %q", err, tc.want)
				}
				if tc.hidden != "" && strings.Contains(err.Error(), tc.hidden) {
					t.Fatalf("server body leaked: %v", err)
				}
			})
		}
	}
}

func TestIdentityGateAndProviderContextAcrossEngines(t *testing.T) {
	testhome.Isolate(t)
	const uuid = "12345678-1234-4123-8123-123456789abc"
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		for _, resumed := range []bool{false, true} {
			for _, failure := range []string{"", "offline", "disabled", "unnamed", "foreign", "wrong-name", "self-offline", "exhausted"} {
				t.Run(engine+"/resume="+map[bool]string{true: "yes", false: "no"}[resumed]+"/"+failure, func(t *testing.T) {
					t.Setenv("CODEX_HOME", t.TempDir())
					t.Setenv("KIMI_CODE_HOME", t.TempDir())
					server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						if strings.HasSuffix(r.URL.Path, "/agent-messaging/list") {
							_ = json.NewEncoder(w).Encode(map[string]any{"scope": "project", "effective_scope": "project", "observed_at": "2026-10-11T12:00:00Z", "total": 1, "addresses": []any{map[string]any{"name": "PeerFixture", "address": "agent:peer", "task_title": "Review workspace"}}})
							return
						}
						if r.URL.Path == "/host/agent-sessions" {
							var body map[string]any
							_ = json.NewDecoder(r.Body).Decode(&body)
							if body["adapter_capabilities"].(map[string]any)["launch_identity_version"] != float64(1) {
								t.Error("missing identity capability")
							}
							if failure == "offline" || failure == "exhausted" {
								w.WriteHeader(503)
								_, _ = w.Write([]byte(`{"code":"agent_name_pool_exhausted"}`))
								return
							}
							name := "Claudia"
							if failure == "unnamed" {
								name = ""
							}
							_ = json.NewEncoder(w).Encode(map[string]any{"enabled": failure != "disabled", "session_id": body["session_id"], "bridge_token": body["bridge_token"], "agent_address": map[string]any{"name": name, "address": "agent:" + uuid, "binding_generation": 1}})
							return
						}
						if strings.HasSuffix(r.URL.Path, "/self") {
							if r.Header.Get("X-Agent-Bridge-Token") == "" || r.Header.Get("X-API-Key") != "" {
								t.Error("self is not bridge scoped")
							}
							if failure == "self-offline" {
								w.WriteHeader(503)
								return
							}
							id := strings.Split(r.URL.Path, "/")[3]
							name := "Claudia"
							if failure == "foreign" {
								id = "foreign"
							}
							if failure == "wrong-name" {
								name = "Tanja"
							}
							_ = json.NewEncoder(w).Encode(Identity{Version: 1, Name: name, UUID: uuid, Address: "agent:" + uuid, SessionID: id, Engine: engine})
							return
						}
						_, _ = w.Write([]byte(`{}`))
					}))
					defer server.Close()
					cfg := &config.Config{Engine: engine, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "test-host-key"}, AgentMessaging: config.AgentMessaging{Enabled: true}}
					runtime, _ := StartConnection(context.Background(), cfg, StartInput{Engine: engine, Resumed: resumed})
					defer runtime.Close("completed", "test")
					identity, err := runtime.RequireIdentity(context.Background(), cfg)
					if failure != "" {
						if err == nil {
							t.Fatal("unconfirmed identity admitted a native launch")
						}
						return
					}
					if err != nil {
						t.Fatal(err)
					}
					args := []string{"--", "Keep this user prompt"}
					if engine == "codex" {
						args = append([]string{"exec"}, args...)
					}
					if engine == "kimi" {
						args, err = AppendKimiIdentityArgs(args, identity, os.Getenv("KIMI_CODE_HOME"))
					} else {
						args, err = AppendIdentityArgs(engine, args, identity)
					}
					if err != nil {
						t.Fatal(err)
					}
					// A separate process receives argv/env: no test-only prompt files or shared context writes.
					cmd := exec.Command(os.Args[0], append([]string{"-test.run=^TestIdentityProviderProcess$", "--"}, args...)...)
					cmd.Env = append(os.Environ(), "CXX_TEST_IDENTITY_PROVIDER=1")
					out, err := cmd.Output()
					if err != nil {
						t.Fatal(err)
					}
					var child struct {
						Args []string `json:"args"`
						Name string   `json:"name"`
					}
					if err = json.Unmarshal(out, &child); err != nil {
						t.Fatal(err)
					}
					context := strings.Join(child.Args, " ")
					if engine == "kimi" {
						raw, readErr := os.ReadFile(filepath.Join(os.Getenv("KIMI_CODE_HOME"), "AGENTS.md"))
						if readErr != nil {
							t.Fatal(readErr)
						}
						context += string(raw)
					}
					for _, value := range []string{"Claudia", runtime.Session().ID, "agent_self", "Keep this user prompt", "PeerFixture", "Review workspace", "snapshot only"} {
						if !strings.Contains(context, value) {
							t.Fatalf("child context missing %s", value)
						}
					}
					// A native identity report can rebind the launch after start;
					// only agent_self may name the address.
					if strings.Contains(context, uuid) {
						t.Fatalf("child context states the launch-time address %s", uuid)
					}
					if child.Name != "Claudia" {
						t.Fatal("child launch name missing")
					}
				})
			}
		}
	}
}

func TestMessagingDisabledDoesNotRequireIdentity(t *testing.T) {
	var runtime *ConnectionRuntime
	identity, err := runtime.RequireIdentity(context.Background(), &config.Config{})
	if err != nil || identity.Name != "" {
		t.Fatalf("disabled identity=%v err=%v", identity, err)
	}
	args := []string{"unchanged"}
	got, err := AppendIdentityArgs("codex", args, identity)
	if err != nil || len(got) != 1 || got[0] != "unchanged" {
		t.Fatal("local-only argv changed")
	}
}

// The same launch credential makes the server's name authoritative: a reassigned
// name after a long outage renames the agent, which is told to rename its
// session and announce the change (2026-11-05 operator decision).
func TestRecoveryKeepsNameOrAdoptsAnnouncedRename(t *testing.T) {
	for _, name := range []string{"Claudia", "Tanja"} {
		t.Run(name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				var body map[string]any
				_ = json.NewDecoder(r.Body).Decode(&body)
				_ = json.NewEncoder(w).Encode(map[string]any{"enabled": true, "session_id": body["session_id"], "bridge_token": body["bridge_token"], "agent_address": map[string]any{"name": name, "address": "agent:12345678-1234-4123-8123-123456789abc", "binding_generation": 2}})
			}))
			defer server.Close()
			session := &Session{ID: newUUID(), BridgeToken: "test-token", LaunchName: "Claudia", BaseURL: server.URL, hostAPIKey: "host-key", http: server.Client(), registrationGeneration: 1, registrationBody: map[string]any{}}
			session.registrationBody["session_id"], session.registrationBody["bridge_token"] = session.ID, session.BridgeToken
			if err := session.recoverRegistration(context.Background(), 1, false); err != nil || session.registrationGeneration != 2 {
				t.Fatalf("same-launch recovery failed: %v", err)
			}
			if session.LaunchName != name {
				t.Fatalf("recovery kept %q, server said %q", session.LaunchName, name)
			}
			text := Identity{Name: session.LaunchName, RenamedFrom: session.renamedFrom, SessionID: "s", Engine: "claude"}.Context()
			if renamed := strings.Contains(text, "NAME CHANGE: your previous launch name Claudia"); renamed != (name == "Tanja") {
				t.Fatalf("rename notice = %t for %s: %s", renamed, name, text)
			}
			if name == "Tanja" && !strings.Contains(text, "call agent_session_name") {
				t.Fatalf("rename notice does not ask for a session rename: %s", text)
			}
		})
	}
}

// 2026-10-16: a capability-only first turn skipped identity and naming because
// the context said "near the start of work"; the timing is the first turn.
func TestIdentityContextRequiresSetupOnEveryFirstTurn(t *testing.T) {
	text := Identity{Name: "Veronica", Address: "agent:12345678-1234-4123-8123-123456789abc", SessionID: "s", Engine: "codex"}.Context()
	for _, want := range []string{
		"On your first turn, before your first response, call agent_self",
		"then call agent_session_name",
		"even when the first turn is only a question or asks you not to act yet",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("identity context missing %q: %s", want, text)
		}
	}
	if strings.Contains(text, "near the start of work") {
		t.Fatalf("identity context keeps work-gated timing: %s", text)
	}
}

func TestLateResumeIdentityConvergesRecovery(t *testing.T) {
	const uuid = "12345678-1234-4123-8123-123456789abc"
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				var body map[string]any
				_ = json.NewDecoder(req.Body).Decode(&body)
				if body["agent_address"] != "agent:"+uuid || body["upstream_session_id"] != "native" || body["binding_generation"] != float64(3) {
					t.Errorf("recovery used stale picker identity: %v", body)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"enabled": true, "session_id": "launch", "bridge_token": "token", "agent_address": map[string]any{"name": "Claudia", "address": "agent:" + uuid, "binding_generation": 3}})
			}))
			defer server.Close()
			s := &Session{ID: "launch", Engine: engine, LaunchName: "Tanja", BridgeToken: "token", BaseURL: server.URL, hostAPIKey: "host-key", http: server.Client(), registrationGeneration: 1, registrationBody: map[string]any{}}
			identity := Identity{Version: 1, Name: "Claudia", UUID: uuid, Address: "agent:" + uuid, SessionID: "foreign", NativeID: "native", Engine: engine, Generation: 3}
			raw, _ := json.Marshal(identity)
			s.observeIdentity(raw)
			if s.LaunchName != "Tanja" {
				t.Fatal("accepted another launch's identity")
			}
			identity.SessionID = s.ID
			raw, _ = json.Marshal(identity)
			s.observeIdentity(raw)
			generation := s.registrationGeneration
			s.observeIdentity(raw)
			if s.registrationGeneration != generation {
				t.Fatal("same identity was not idempotent")
			}
			if s.LaunchName != "Claudia" {
				t.Fatal("did not restore transcript name")
			}
			if err := s.recoverRegistration(context.Background(), generation, false); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestRecoveryDoesNotOverwriteLateNativeBinding(t *testing.T) {
	const uuid = "12345678-1234-4123-8123-123456789abc"
	started, release := make(chan struct{}), make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		close(started)
		<-release
		_ = json.NewEncoder(w).Encode(map[string]any{"enabled": true, "session_id": "launch", "bridge_token": "token", "agent_address": map[string]any{"name": "Tanja", "address": "agent:" + uuid, "binding_generation": 1}})
	}))
	defer server.Close()
	s := &Session{ID: "launch", Engine: "codex", LaunchName: "Tanja", BridgeToken: "token", BaseURL: server.URL, hostAPIKey: "host-key", http: server.Client(), registrationGeneration: 1, registrationBody: map[string]any{"session_id": "launch"}}
	done := make(chan error, 1)
	go func() { done <- s.recoverRegistration(context.Background(), 1, false) }()
	<-started
	raw, _ := json.Marshal(Identity{Version: 1, Name: "Claudia", UUID: uuid, Address: "agent:" + uuid, SessionID: s.ID, NativeID: "native", Engine: s.Engine, Generation: 3})
	s.observeIdentity(raw)
	close(release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if s.LaunchName != "Claudia" || s.registrationBody["binding_generation"] != 3 {
		t.Fatal("stale recovery overwrote native binding")
	}
}

// 2026-10-18: the hint named the launch-time address while agent_self already
// returned the address a later native identity report had rebound the launch
// to. The hint is fixed at native start, so it must not state an address.
func TestIdentityContextOmitsTheRebindableAddress(t *testing.T) {
	uuid := "12345678-1234-4123-8123-123456789abc"
	text := Identity{Name: "Helga", UUID: uuid, Address: "agent:" + uuid, SessionID: "557bb6a4-a9bf-4002-be32-4b98106be6d4", Engine: "claude"}.Context()
	if strings.Contains(text, uuid) {
		t.Fatalf("identity context states a launch-time address: %s", text)
	}
	for _, want := range []string{
		"your name is Helga;",
		"your launch session ID is 557bb6a4-a9bf-4002-be32-4b98106be6d4;",
		"engine is claude.",
		"agent_self is the only source of your current agent name and address",
		"If agent_self names you differently from Helga, use the agent_self name everywhere",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("identity context missing %q: %s", want, text)
		}
	}
}
