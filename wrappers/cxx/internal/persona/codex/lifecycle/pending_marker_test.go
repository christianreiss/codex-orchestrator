package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/codex"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Codex pending-auth marker (2026-11-29): the worker writes its marker before
// every auth pass. Before this, Codex never said that a pass sent nothing, so
// a retrieve-only pass that failed without an HTTP status kept the marker, and
// every later pass became a read-back that could not settle.

func writePendingMarker(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256(raw)
	marker, _ := json.Marshal(map[string]string{"generation": hex.EncodeToString(sum[:])})
	if err := os.WriteFile(filepath.Join(filepath.Dir(path), ".cxx-communicator-pending-auth.json"), marker, 0o600); err != nil {
		t.Fatal(err)
	}
}

func codexWorkerConfig(base string) *config.Config {
	return &config.Config{Engine: "codex", Host: config.Host{Secure: true}, Orchestrator: config.Orchestrator{BaseURL: base, APIKey: "fixture"}}
}

func requestCommand(t *testing.T, r *http.Request) string {
	t.Helper()
	var body struct {
		Command string `json:"command"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	return body.Command
}

func TestCodexRetrieveOnlyPassSettlesTheMarker(t *testing.T) {
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	for _, verification := range []string{"verified", "pending"} {
		t.Run(verification, func(t *testing.T) {
			var commands []string
			var commandsMu sync.Mutex
			client, _ := sessionAuthClient(t, true, func(w http.ResponseWriter, r *http.Request) {
				commandsMu.Lock()
				commands = append(commands, requestCommand(t, r))
				n := len(commands)
				commandsMu.Unlock()
				_ = n
				sessionAuthReply(w, "valid", verification, "")
			})
			result := CommunicatorWork(context.Background(), codexWorkerConfig(client.BaseURL), communicator.SyncRequest{Operation: "auth"})
			commandsMu.Lock()
			seen := append([]string(nil), commands...)
			commandsMu.Unlock()
			if len(seen) != 1 || seen[0] != "retrieve" {
				t.Fatalf("commands = %v, want one retrieve", commands)
			}
			if !result.NoAuthCandidate {
				t.Fatalf("retrieve-only pass not flagged: %+v", result)
			}
			if verification == "pending" && result.Error == nil {
				t.Fatal("fixture: an unverified head must fail the pass")
			}
			if !communicator.PendingSettled(result, false) {
				t.Fatalf("retrieve-only pass keeps the marker: %+v", result)
			}
		})
	}
}

func TestCodexUploadWithLostAnswerKeepsTheMarker(t *testing.T) {
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	var stores atomic.Int32
	client, _ := sessionAuthClient(t, false, func(w http.ResponseWriter, r *http.Request) {
		if requestCommand(t, r) == "store" {
			stores.Add(1)
		}
		// The store reached the server; its answer never comes back.
		panic(http.ErrAbortHandler)
	})
	result := CommunicatorWork(context.Background(), codexWorkerConfig(client.BaseURL), communicator.SyncRequest{Operation: "auth"})
	if stores.Load() == 0 || result.Error == nil {
		t.Fatalf("fixture: stores=%d result=%+v", stores.Load(), result)
	}
	if result.NoAuthCandidate || result.PendingResolved {
		t.Fatalf("an offered upload was reported as none: %+v", result)
	}
	if communicator.PendingSettled(result, false) {
		t.Fatal("an upload of unknown outcome dropped its marker")
	}
}

// A marker naming a generation the server itself had (materialized from a
// verified canonical) records no upload that could lose a credential: the
// pass runs as a regular one and its retrieve settles the marker, even when
// it fails like the 0.9.220 pass that left the marker.
func TestCodexMarkerOverAServerKnownGenerationIsCleared(t *testing.T) {
	var commands []string
	var commandsMu sync.Mutex
	client, path := sessionAuthClient(t, true, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		commandsMu.Lock()
		commands = append(commands, body["command"].(string))
		n := len(commands)
		commandsMu.Unlock()
		_ = n
		if body["command"] != "retrieve" || body["digest"] == nil || body["digest"] == "" {
			t.Errorf("want a digest retrieve of the known generation, got %v", body)
		}
		sessionAuthReply(w, "valid", "pending", "")
	})
	writePendingMarker(t, path)
	if !communicator.PendingAuth(client.BaseURL, "codex", path) {
		t.Fatal("fixture marker does not name the current file")
	}
	if pendingAuthBlocks(client.BaseURL, path) {
		t.Fatal("in-process gates refuse a marker over a server-known generation")
	}
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	result := CommunicatorWork(context.Background(), codexWorkerConfig(client.BaseURL), communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
	commandsMu.Lock()
	seen := append([]string(nil), commands...)
	commandsMu.Unlock()
	if len(seen) != 1 || !result.PendingResolved || !result.NoAuthCandidate || result.Error == nil {
		t.Fatalf("commands=%v result=%+v", commands, result)
	}
	if !communicator.PendingSettled(result, true) {
		t.Fatal("marker over a server-known generation kept")
	}
}

// A read-back that finds the server holding exactly the local credentials,
// verified, settles the marker even when the acknowledgement is held.
func TestCodexReadbackConfirmingTheServerStateClearsTheMarker(t *testing.T) {
	for _, logout := range []bool{false, true} {
		t.Run(map[bool]string{false: "acknowledged", true: "acknowledgement held by logout"}[logout], func(t *testing.T) {
			client, path := sessionAuthClient(t, false, func(w http.ResponseWriter, r *http.Request) {
				if requestCommand(t, r) != "retrieve" {
					t.Error("read-back replayed the upload")
				}
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "valid", "engine": "codex", "verification_state": "verified", "auth": json.RawMessage(sessionAuthOld)})
			})
			if logout {
				generation, _ := codex.CurrentAuthGeneration()
				if _, err := codex.MarkLogoutIntent(generation); err != nil {
					t.Fatal(err)
				}
			}
			for _, bootstrap := range []bool{false, true} {
				result := reconcileUnknownAuth(context.Background(), client, path, bootstrap)
				if !result.PendingResolved || !result.NoAuthCandidate || result.Uploaded == logout {
					t.Fatalf("bootstrap=%v result=%+v", bootstrap, result)
				}
				if !communicator.PendingSettled(result, true) {
					t.Fatalf("bootstrap=%v: confirmed server state kept the marker", bootstrap)
				}
			}
		})
	}
}

// Without proof the marker stays: an unlisted generation whose read-back
// shows another (or an unverified) head may still be an upload of unknown
// outcome, and the in-process gates keep refusing to replay it.
func TestCodexMarkerKeptWhileTheUploadOutcomeIsUnknown(t *testing.T) {
	for _, verification := range []string{"verified", "pending"} {
		t.Run(verification, func(t *testing.T) {
			client, path := sessionAuthClient(t, false, func(w http.ResponseWriter, r *http.Request) {
				if requestCommand(t, r) != "retrieve" {
					t.Error("unknown upload replayed")
				}
				other := strings.Replace(sessionAuthOld, `"old"`, `"different"`, 1)
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "outdated", "engine": "codex", "verification_state": verification, "auth": json.RawMessage(other)})
			})
			writePendingMarker(t, path)
			if !pendingAuthBlocks(client.BaseURL, path) {
				t.Fatal("in-process gate ignores an unresolved upload")
			}
			t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
			result := CommunicatorWork(context.Background(), codexWorkerConfig(client.BaseURL), communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
			if result.PendingResolved || result.NoAuthCandidate || communicator.PendingSettled(result, true) {
				t.Fatalf("unresolved upload settled: %+v", result)
			}
		})
	}
}

// The shortcut never excuses this pass's own store: the server lost the
// known generation, the pass offers it again and the answer is lost.
func TestCodexServerKnownMarkerKeptWhenThePassOwnStoreIsLost(t *testing.T) {
	var commands []string
	var commandsMu sync.Mutex
	client, path := sessionAuthClient(t, true, func(w http.ResponseWriter, r *http.Request) {
		commandsMu.Lock()
		commands = append(commands, requestCommand(t, r))
		n := len(commands)
		commandsMu.Unlock()
		_ = n
		if n == 1 {
			sessionAuthReply(w, "missing", "", "")
			return
		}
		panic(http.ErrAbortHandler)
	})
	writePendingMarker(t, path)
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	result := CommunicatorWork(context.Background(), codexWorkerConfig(client.BaseURL), communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
	commandsMu.Lock()
	seen := append([]string(nil), commands...)
	commandsMu.Unlock()
	if len(seen) < 2 || seen[0] != "retrieve" || seen[1] != "store" {
		t.Fatalf("fixture: commands=%v", commands)
	}
	if !result.PendingResolved || result.NoAuthCandidate || communicator.PendingSettled(result, true) {
		t.Fatalf("the pass's own lost store dropped the marker: %+v", result)
	}
}
