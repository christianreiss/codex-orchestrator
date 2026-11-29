package lifecycle

import (
	"context"
	"encoding/json"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

func retrieveBody(t *testing.T, r *http.Request) map[string]any {
	t.Helper()
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	if body["command"] != "retrieve" {
		t.Errorf("want a retrieve, got %v", body)
	}
	return body
}

// nativeLoginFixture replaces the fixture's materialized canonical with a
// native login that generation.json does not bind: the server never saw it.
func nativeLoginFixture(t *testing.T) string {
	t.Helper()
	path, _ := sessionFixture(t)
	if err := os.WriteFile(path, sessionPayload("native-login", time.Now().Add(-2*time.Hour)), 0o600); err != nil {
		t.Fatal(err)
	}
	if snap, err := claude.ReadAuthSnapshot(false); err != nil || snap.ServerDigest != "" || !snap.Usable {
		t.Fatalf("fixture: %+v %v", snap, err)
	}
	return path
}

// A marker left by cxx 0.9.220 after a failed retrieve-only pass names a
// generation the server itself had (generation.json binds it to a verified
// canonical). It records no upload that could lose a credential: the pass
// runs as a regular one and settles the marker even when it fails again.
func TestClaudeMarkerOverAServerKnownGenerationIsCleared(t *testing.T) {
	path, _ := sessionFixture(t)
	snap, err := claude.ReadAuthSnapshot(false)
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := claude.AcknowledgeAuthGeneration(context.Background(), snap.Generation, strings.Repeat("a", 64)); err != nil || !ok {
		t.Fatalf("fixture acknowledgement: %v %v", ok, err)
	}
	writeStaleMarker(t, path)
	cfg := workerConfig(t, func(w http.ResponseWriter, r *http.Request) {
		if body := retrieveBody(t, r); body["digest"] != strings.Repeat("a", 64) {
			t.Errorf("want the known generation's digest retrieve, got %v", body)
		}
		canonicalSessionResponse(w, sessionPayload("remote", time.Now().Add(-time.Hour)), "pending")
	})
	if !communicator.PendingAuth(cfg.Orchestrator.BaseURL, "claude", path) {
		t.Fatal("fixture marker does not name the current file")
	}
	if pendingAuthBlocks(cfg.Orchestrator.BaseURL, path) {
		t.Fatal("in-process gates refuse a marker over a server-known generation")
	}
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	result := CommunicatorWork(context.Background(), cfg, communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
	if !result.PendingResolved || !result.NoAuthCandidate || result.Error == nil || !strings.Contains(result.Error.Message, ErrSessionAuthUnverified.Error()) {
		t.Fatalf("result=%+v err=%v", result, result.Error)
	}
	if !communicator.PendingSettled(result, true) {
		t.Fatal("marker over a server-known generation kept")
	}
}

// A read-back that finds the server holding exactly the local credentials,
// verified, settles the marker, also in a bootstrap pass.
func TestClaudeReadbackConfirmingTheServerStateClearsTheMarker(t *testing.T) {
	path := nativeLoginFixture(t)
	local, err := claude.ReadAuthSnapshot(false)
	if err != nil {
		t.Fatal(err)
	}
	client := sessionClient(t, func(w http.ResponseWriter, r *http.Request) {
		retrieveBody(t, r)
		canonicalSessionResponse(w, json.RawMessage(local.Raw), "verified")
	})
	for _, bootstrap := range []bool{false, true} {
		result := reconcileUnknownAuth(context.Background(), client, path, bootstrap)
		if !result.PendingResolved || !result.NoAuthCandidate || result.Error != nil || result.Deferred {
			t.Fatalf("bootstrap=%v result=%+v err=%v", bootstrap, result, result.Error)
		}
		if !communicator.PendingSettled(result, true) {
			t.Fatalf("bootstrap=%v: confirmed server state kept the marker", bootstrap)
		}
	}
}

// Without proof the marker stays: an unbound generation whose read-back shows
// another or an unverified head may still be an upload of unknown outcome.
func TestClaudeMarkerKeptWhileTheUploadOutcomeIsUnknown(t *testing.T) {
	for _, verification := range []string{"verified", "pending"} {
		t.Run(verification, func(t *testing.T) {
			path := nativeLoginFixture(t)
			writeStaleMarker(t, path)
			cfg := workerConfig(t, func(w http.ResponseWriter, r *http.Request) {
				retrieveBody(t, r)
				// Older than the local file: no newer head supersedes it.
				canonicalSessionResponse(w, sessionPayload("other", time.Now().Add(-3*time.Hour)), verification)
			})
			if !pendingAuthBlocks(cfg.Orchestrator.BaseURL, path) {
				t.Fatal("in-process gate ignores an unresolved upload")
			}
			t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
			result := CommunicatorWork(context.Background(), cfg, communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
			if result.PendingResolved || result.NoAuthCandidate || communicator.PendingSettled(result, true) {
				t.Fatalf("unresolved upload settled: %+v", result)
			}
			if result.Error == nil || !strings.Contains(result.Error.Message, "remains unknown") {
				t.Fatalf("want the unresolved read-back, got %+v", result)
			}
		})
	}
}

// The shortcut never excuses this pass's own store: the server lost the
// known generation, the pass offers it again and the answer is lost.
func TestClaudeServerKnownMarkerKeptWhenThePassOwnStoreIsLost(t *testing.T) {
	path, _ := sessionFixture(t)
	writeStaleMarker(t, path)
	var commands []string
	var commandsMu sync.Mutex
	cfg := workerConfig(t, func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		commandsMu.Lock()
		commands = append(commands, body["command"].(string))
		n := len(commands)
		commandsMu.Unlock()
		_ = n
		if n == 1 {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"status": "missing"})
			return
		}
		panic(http.ErrAbortHandler)
	})
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	result := CommunicatorWork(context.Background(), cfg, communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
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
