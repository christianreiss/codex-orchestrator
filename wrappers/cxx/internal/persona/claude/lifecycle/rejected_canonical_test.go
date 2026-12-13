package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
)

// rejectedClearFixture installs a canonical (the generation sidecar binds it),
// then replaces it with Claude Code's invalid_grant record of the given age.
// It returns the canonical digest the sidecar names.
func rejectedClearFixture(t *testing.T, age time.Duration) string {
	t.Helper()
	path := deadTokenFixture(t)
	at := time.Now().Add(-age)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	home, _ := os.UserHomeDir()
	raw, err := os.ReadFile(filepath.Join(home, ".clx", "auth", "generation.json"))
	if err != nil {
		t.Fatal(err)
	}
	var sidecar struct {
		CanonicalDigest string `json:"canonical_digest"`
	}
	if err := json.Unmarshal(raw, &sidecar); err != nil || len(sidecar.CanonicalDigest) != 64 {
		t.Fatalf("fixture sidecar = %s (%v)", raw, err)
	}
	return sidecar.CanonicalDigest
}

type reportRecorder struct {
	mu      sync.Mutex
	reports []map[string]any
	bodies  []string
}

func (r *reportRecorder) record(t *testing.T, req *http.Request) map[string]any {
	t.Helper()
	var body map[string]any
	if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
		t.Errorf("decode request: %v", err)
	}
	encoded, _ := json.Marshal(body)
	r.mu.Lock()
	defer r.mu.Unlock()
	r.bodies = append(r.bodies, string(encoded))
	report, _ := body["rejected_canonical"].(map[string]any)
	r.reports = append(r.reports, report)
	return report
}

func (r *reportRecorder) at(i int) map[string]any {
	r.mu.Lock()
	defer r.mu.Unlock()
	if i >= len(r.reports) {
		return nil
	}
	return r.reports[i]
}

func failedHeadResponse(w http.ResponseWriter, result string) {
	w.Header().Set("Content-Type", "application/json")
	body := map[string]any{"status": "outdated", "engine": "claude", "verification_state": "failed", "verification_reason": "Claude Code could not refresh this login"}
	if result != "" {
		body["rejected_canonical_result"] = result
	}
	_ = json.NewEncoder(w).Encode(body)
}

func TestSessionSyncReportsTheRejectedCanonicalOnce(t *testing.T) {
	digest := rejectedClearFixture(t, 2*time.Minute)
	var seen reportRecorder
	client := sessionClient(t, func(w http.ResponseWriter, req *http.Request) {
		report := seen.record(t, req)
		result := ""
		if report != nil {
			result = "applied"
		}
		failedHeadResponse(w, result)
	})
	if _, err := SyncSessionAuth(context.Background(), client, nil); !errors.Is(err, ErrSessionAuthUnverified) {
		t.Fatalf("first sync err = %v, want the failed head", err)
	}
	first := seen.at(0)
	if first == nil || first["digest"] != digest || first["reason"] != claude.RejectedCanonicalReason || first["account_uuid"] != "acct-a" {
		t.Fatalf("report = %v, want the installed canonical %s", first, digest)
	}
	if strings.Contains(seen.bodies[0], "fixture-refresh") || strings.Contains(seen.bodies[0], `"old"`) {
		t.Fatalf("report carried credential material: %s", seen.bodies[0])
	}
	if _, err := SyncSessionAuth(context.Background(), client, nil); !errors.Is(err, ErrSessionAuthUnverified) {
		t.Fatalf("second sync err = %v", err)
	}
	if again := seen.at(1); again != nil {
		t.Fatalf("answered report sent again: %v", again)
	}
}

func TestSessionSyncRetriesADeclinedOrUnansweredReport(t *testing.T) {
	for _, result := range []string{"declined", ""} {
		t.Run("result="+result, func(t *testing.T) {
			rejectedClearFixture(t, 2*time.Minute)
			var seen reportRecorder
			client := sessionClient(t, func(w http.ResponseWriter, req *http.Request) {
				seen.record(t, req)
				failedHeadResponse(w, result)
			})
			for i := 0; i < 2; i++ {
				_, _ = SyncSessionAuth(context.Background(), client, nil)
				if seen.at(i) == nil {
					t.Fatalf("sync %d did not carry the pending report", i)
				}
			}
		})
	}
}

func TestSessionSyncDoesNotReportAYoungClear(t *testing.T) {
	rejectedClearFixture(t, 5*time.Second)
	var seen reportRecorder
	client := sessionClient(t, func(w http.ResponseWriter, req *http.Request) {
		seen.record(t, req)
		failedHeadResponse(w, "")
	})
	_, _ = SyncSessionAuth(context.Background(), client, nil)
	if report := seen.at(0); report != nil {
		t.Fatalf("young clear reported: %v", report)
	}
}

func TestPostRunReportsAClearedLoginInsteadOfAMissingOne(t *testing.T) {
	digest := rejectedClearFixture(t, 2*time.Minute)
	var seen reportRecorder
	client := sessionClient(t, func(w http.ResponseWriter, req *http.Request) {
		seen.record(t, req)
		failedHeadResponse(w, "applied")
	})
	before := snapshotAuthGeneration()
	status, tone, _ := postRunAuthUploadAttemptWithError(context.Background(), client, slog.New(slog.DiscardHandler), before, nil)
	if status != "login rejected" || tone != ui.ToneWarn {
		t.Fatalf("post-run = (%q, %v)", status, tone)
	}
	if report := seen.at(0); report == nil || report["digest"] != digest {
		t.Fatalf("post-run report = %v", report)
	}
	if claude.HasLogoutIntent() {
		t.Fatal("a cleared login was recorded as a logout")
	}
}

func TestBootstrapCarriesTheReportWithoutACandidate(t *testing.T) {
	digest := rejectedClearFixture(t, 2*time.Minute)
	path, _ := claude.AuthPath()
	var requests []orchestrator.BundleRequest
	client := sessionClient(t, func(w http.ResponseWriter, r *http.Request) {
		var req orchestrator.BundleRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		requests = append(requests, req)
		w.Header().Set("Content-Type", "application/json")
		auth := map[string]any{"status": "outdated", "verification_state": "failed"}
		if req.RejectedCanonical != nil {
			auth["rejected_canonical_result"] = "applied"
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"auth": auth})
	})
	for i := 0; i < 2; i++ {
		_, _, _, _, _, _, _ = bootstrapWithProgress(context.Background(), client, slog.New(slog.DiscardHandler), false, path, true, nil)
	}
	if len(requests) < 2 {
		t.Fatalf("requests = %d", len(requests))
	}
	first := requests[0]
	if first.RejectedCanonical == nil || first.RejectedCanonical.Digest != digest || len(first.AuthCandidate) != 0 || first.AuthDigest != "" {
		t.Fatalf("first bootstrap = %+v", first)
	}
	if requests[len(requests)-1].RejectedCanonical != nil {
		t.Fatal("answered report sent again on the next bootstrap")
	}
}
