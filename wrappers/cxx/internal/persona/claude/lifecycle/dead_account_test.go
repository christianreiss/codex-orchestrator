package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
)

// Incident fixtures (host biest, 2026-11-29): a live switch moved the scope
// onto account 1, whose head (payload 934) had an access token expired for
// days and a dead refresh token, still marked verified on the server.

func expiredHead() json.RawMessage {
	return canonicalWithExpiry("expired-access", "acct-a", time.Now().Add(-72*time.Hour))
}

// writeStaleMarker leaves the worker's pending-auth marker naming the current
// native file, as the failed retrieve-only heal did on biest.
func writeStaleMarker(t *testing.T, path string) {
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

// ageRejectedClear moves the recorded first clear back by age, as if that
// much time had passed since Claude Code blanked the tokens.
func ageRejectedClear(t *testing.T, age time.Duration) {
	t.Helper()
	home, _ := os.UserHomeDir()
	path := filepath.Join(home, ".clx", "auth", "rejected-canonical.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var state map[string]any
	if err := json.Unmarshal(raw, &state); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(-age)
	state["first_cleared_at"] = at.UTC().Format(time.RFC3339Nano)
	raw, _ = json.Marshal(state)
	if err := os.WriteFile(path, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	native, _ := claude.AuthPath()
	_ = os.Chtimes(native, at, at)
}

func workerConfig(t *testing.T, handler http.HandlerFunc) *config.Config {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return &config.Config{Engine: "claude", Host: config.Host{Secure: true}, Orchestrator: config.Orchestrator{BaseURL: server.URL, APIKey: "fixture"}}
}

func pendingNotice(t *testing.T) authnotice.Notice {
	t.Helper()
	delivery, err := authnotice.Prepare("claude", "dead-account-test")
	if err != nil {
		t.Fatal(err)
	}
	if delivery == nil {
		return authnotice.Notice{}
	}
	defer delivery.Abort()
	return delivery.Notice
}

// The first pass sees a 0.1 s old clear: too young to report. The worker
// asks the scheduler for a pass when the report falls due, and that pass
// carries the report and tells running sessions to sign in again.
func TestDeadClearIsReportedWhenTheReportFallsDue(t *testing.T) {
	digest := rejectedClearFixture(t, 100*time.Millisecond)
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	var seen reportRecorder
	cfg := workerConfig(t, func(w http.ResponseWriter, req *http.Request) {
		if report := seen.record(t, req); report != nil {
			failedHeadResponse(w, "applied")
			return
		}
		canonicalSessionResponse(w, expiredHead(), "verified")
	})
	started := time.Now()
	first := CommunicatorWork(context.Background(), cfg, communicator.SyncRequest{Operation: "auth"})
	if first.Error == nil || !first.NoAuthCandidate || seen.at(0) != nil {
		t.Fatalf("young clear: result=%+v report=%v", first, seen.at(0))
	}
	due := time.UnixMilli(first.RetryAtMs)
	if low, high := started.Add(claude.RejectedCanonicalReportDelay-time.Second), time.Now().Add(claude.RejectedCanonicalReportDelay+2*time.Second); due.Before(low) || due.After(high) {
		t.Fatalf("retry at %v, want about a minute after the clear", due)
	}
	if notice := pendingNotice(t); notice.Detail != "" {
		t.Fatalf("a young clear (maybe a lost refresh race) must not ask for a login: %q", notice.Detail)
	}

	ageRejectedClear(t, claude.RejectedCanonicalReportDelay+time.Second)
	second := CommunicatorWork(context.Background(), cfg, communicator.SyncRequest{Operation: "auth"})
	report := seen.at(1)
	if report == nil || report["digest"] != digest || report["reason"] != claude.RejectedCanonicalReason {
		t.Fatalf("due pass report = %v, want canonical %s", report, digest)
	}
	if second.RetryAtMs != 0 || !second.NoAuthCandidate {
		t.Fatalf("due pass result = %+v", second)
	}
	if notice := pendingNotice(t); !strings.Contains(notice.Detail, "sign in again") {
		t.Fatalf("running sessions not told to sign in: %q", notice.Detail)
	}
}

// A marker left by an earlier failed heal no longer turns the worker's pass
// into a read-back that can never settle: the heal runs and adopts.
func TestReconcileOnlyOverADeadClearHeals(t *testing.T) {
	path := deadTokenFixture(t)
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	winner := canonicalWithExpiry("winner-access", "acct-a", time.Now().Add(8*time.Hour))
	cfg := workerConfig(t, func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		if body["command"] != "retrieve" || body["digest"] != nil || body["auth"] != nil {
			t.Errorf("dead-token heal must be a digest-less retrieve, got %v", body)
		}
		canonicalSessionResponse(w, winner, "verified")
	})
	result := CommunicatorWork(context.Background(), cfg, communicator.SyncRequest{Operation: "auth", ReconcileOnly: true})
	if result.Error != nil || !result.Adopted || !result.NoAuthCandidate {
		t.Fatalf("result=%+v err=%v", result, result.Error)
	}
	if raw, _ := os.ReadFile(path); !strings.Contains(string(raw), "winner-access") {
		t.Fatalf("dead clear not healed: %s", raw)
	}
}

// In the launch process (session sync, the post-run report) a stale marker
// naming the dead clear no longer hides the clear from the report.
func TestStaleMarkerOverADeadClearBlocksNeitherReportNorPostRun(t *testing.T) {
	t.Run("session sync", func(t *testing.T) {
		digest := rejectedClearFixture(t, 2*time.Minute)
		path, _ := claude.AuthPath()
		writeStaleMarker(t, path)
		var seen reportRecorder
		client := sessionClient(t, func(w http.ResponseWriter, req *http.Request) {
			seen.record(t, req)
			failedHeadResponse(w, "applied")
		})
		if !communicator.PendingAuth(client.BaseURL, "claude", path) {
			t.Fatal("fixture marker does not name the clear")
		}
		if _, err := SyncSessionAuth(context.Background(), client, nil); !errors.Is(err, ErrSessionAuthUnverified) {
			t.Fatalf("err = %v, want the failed head (no unresolved-upload refusal)", err)
		}
		if report := seen.at(0); report == nil || report["digest"] != digest {
			t.Fatalf("report = %v", report)
		}
	})
	t.Run("post-run", func(t *testing.T) {
		digest := rejectedClearFixture(t, 2*time.Minute)
		path, _ := claude.AuthPath()
		writeStaleMarker(t, path)
		var seen reportRecorder
		client := sessionClient(t, func(w http.ResponseWriter, req *http.Request) {
			seen.record(t, req)
			failedHeadResponse(w, "applied")
		})
		status, _ := maybePostRunAuthUpload(client, slog.New(slog.DiscardHandler), claude.AuthGeneration{}, nil)
		if status != "login rejected" {
			t.Fatalf("post-run status = %q, want the rejected login reported", status)
		}
		if report := seen.at(0); report == nil || report["digest"] != digest {
			t.Fatalf("post-run report = %v", report)
		}
	})
}

// P0 (2026-11-29): a scope on a dead account could not switch away, because
// the dead-token clear never counted as flushed. It holds nothing to upload,
// so the flush succeeds and the switched write replaces the clear.
func TestScopeSwitchesAwayFromADeadAccount(t *testing.T) {
	for _, relaxed := range []bool{false, true} {
		t.Run(map[bool]string{false: "strict", true: "relaxed"}[relaxed], func(t *testing.T) {
			rejectedClearFixture(t, 100*time.Millisecond)
			path, _ := claude.AuthPath()
			writeStaleMarker(t, path)
			client := sessionClient(t, func(w http.ResponseWriter, _ *http.Request) {
				canonicalSessionResponse(w, expiredHead(), "verified")
			})
			client.Pool = accountpool.Load("claude", path, client.BaseURL)
			client.Pool.AccountID = 1
			clear, err := claude.ReadAuthSnapshot(false)
			if err != nil {
				t.Fatal(err)
			}
			flushed, err := flushAccountAuth(context.Background(), client, slog.New(slog.DiscardHandler), relaxed)
			if err != nil || flushed.Bound != nil || flushed.Generation != clear.Generation {
				t.Fatalf("flush = %+v err=%v, want the clear's generation", flushed, err)
			}
			target := canonicalWithExpiry("target-access", "acct-b", time.Now().Add(8*time.Hour))
			_, applied, err := claude.WriteSwitchedAccountIfCurrent(context.Background(), target, strings.Repeat("c", 64), "verified", flushed.Generation)
			if err != nil || !applied {
				t.Fatalf("switched write over the clear: applied=%v err=%v", applied, err)
			}
			if raw, _ := os.ReadFile(path); !strings.Contains(string(raw), "target-access") {
				t.Fatalf("switched credentials not written: %s", raw)
			}
		})
	}
}

// A clear of the previous account under a binding that already moved is a
// switched write that never happened: the flush hands the bound head to the
// turn gate instead of reporting nothing to do.
func TestDeadClearOfThePreviousAccountIsRepairedThroughTheTurnGate(t *testing.T) {
	deadTokenFixture(t)
	path, _ := claude.AuthPath()
	bound := canonicalWithExpiry("bound-access", "acct-b", time.Now().Add(8*time.Hour))
	client := sessionClient(t, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"status": "outdated", "auth": bound, "account_id": 2, "canonical_digest": strings.Repeat("b", 64), "verification_state": "verified"})
	})
	client.Pool = accountpool.Load("claude", path, client.BaseURL)
	client.Pool.AccountID = 2
	flushed, err := flushAccountAuth(context.Background(), client, slog.New(slog.DiscardHandler), false)
	if err != nil || flushed.Bound == nil || flushed.Bound.AccountID != 2 || !strings.Contains(string(flushed.Bound.Auth), "bound-access") {
		t.Fatalf("flush = %+v err=%v, want the bound account's head", flushed, err)
	}
	if !client.Pool.RepairPending() {
		t.Fatal("repair not flagged for the turn gate")
	}
}

func TestLoginPromptsNameTheBoundAccount(t *testing.T) {
	email := "alice@example.com"
	for _, tc := range []struct {
		account loginAccount
		want    string
	}{
		{loginAccount{ID: 1, Label: "Private", Email: email}, "Sign in as Private (#1, alice@example.com)."},
		{loginAccount{ID: 1, Label: email, Email: email}, "Sign in as alice@example.com (#1)."},
		{loginAccount{ID: 4}, "Sign in as #4."},
		{loginAccount{}, ""},
	} {
		if got := tc.account.SignInHint(); got != tc.want {
			t.Errorf("SignInHint(%+v) = %q, want %q", tc.account, got, tc.want)
		}
	}
	resp := &orchestrator.AuthRetrieveResponse{AccountID: 1, QuotaPool: &orchestrator.QuotaPool{Accounts: []poolview.Account{{ID: 1, Label: "Private", Email: &email}, {ID: 2, Label: "Work"}}}}
	if got := expectedLoginAccount(nil, resp).SignInHint(); got != "Sign in as Private (#1, alice@example.com)." {
		t.Fatalf("expected account from the answer = %q", got)
	}

	// The recovery prompt carries the hint (declined here: no login starts).
	t.Setenv("HOME", t.TempDir())
	previousTerminal := lifecycleIsTerminal
	lifecycleIsTerminal = func(int) bool { return true }
	t.Cleanup(func() { lifecycleIsTerminal = previousTerminal })
	stubRecoveryPrompt(t, "n\n")
	var err error
	out := captureStderr(t, func() {
		err = recoverClaudeAuth(context.Background(), &config.Config{}, nil, slog.New(slog.DiscardHandler), "Login expired", nil, loginAccount{ID: 1, Label: "Private", Email: email})
	})
	if !errors.Is(err, errAuthRecoveryDeclined) || !strings.Contains(out, "Sign in as Private (#1, alice@example.com).") {
		t.Fatalf("err=%v prompt=%q", err, out)
	}
}

func TestLoginOfAnotherAccountIsReportedNotTakenForTheBoundOne(t *testing.T) {
	work := loginAccount{ID: 2, Label: "Work", Bound: true}
	private := loginAccount{ID: 1, Label: "Private", Bound: true}
	pool := &orchestrator.QuotaPool{Accounts: []poolview.Account{{ID: 2, Label: "Work"}}}
	if m := signedInOtherAccount(private, &orchestrator.AuthRetrieveResponse{AccountID: 2, QuotaPool: pool}); m == nil || m.SignedIn != work ||
		!strings.Contains(m.Error(), "You signed in as Work (#2), this host is bound to Private (#1).") {
		t.Fatalf("mismatch = %+v", m)
	}
	if m := signedInOtherAccount(private, &orchestrator.AuthRetrieveResponse{AccountID: 1, PresentedAccountID: 2}); m == nil || m.SignedIn.ID != 2 {
		t.Fatalf("presented account ignored: %+v", m)
	}
	for _, resp := range []*orchestrator.AuthRetrieveResponse{{AccountID: 1}, {}, nil} {
		if m := signedInOtherAccount(private, resp); m != nil {
			t.Fatalf("false mismatch for %+v: %v", resp, m)
		}
	}
	if m := signedInOtherAccount(loginAccount{}, &orchestrator.AuthRetrieveResponse{AccountID: 2}); m != nil {
		t.Fatalf("unknown binding claimed a mismatch: %v", m)
	}
	// Without a binding the expected account is only the one an answer was
	// for: it names the sign-in, but the host is not bound to it.
	unbound := expectedLoginAccount(nil, &orchestrator.AuthRetrieveResponse{AccountID: 1})
	if m := signedInOtherAccount(unbound, &orchestrator.AuthRetrieveResponse{AccountID: 2}); m != nil || unbound.SignInHint() != "Sign in as #1." {
		t.Fatalf("unbound fallback claimed a mismatch: %v (hint %q)", m, unbound.SignInHint())
	}

	// End to end: the login lands as account 2. Declining another try fails
	// the recovery; accepting it signs in again and the right account wins.
	for _, tc := range []struct {
		name    string
		answers string
		stores  []int64
		wantErr bool
	}{
		{"declined", "\nn\n", []int64{2}, true},
		{"signed in again", "\n\n", []int64{2, 1}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			bin := filepath.Join(t.TempDir(), "claude")
			writeTestScript(t, bin, `#!/bin/sh
mkdir -p "$HOME/.claude"
printf '%s' '{"claudeAiOauth":{"accessToken":"login","refreshToken":"refresh"}}' > "$HOME/.claude/.credentials.json"
`)
			t.Setenv("CLX_CLAUDE_BIN", bin)
			calls := 0
			client := sessionClient(t, func(w http.ResponseWriter, _ *http.Request) {
				account := tc.stores[len(tc.stores)-1]
				if calls < len(tc.stores) {
					account = tc.stores[calls]
				}
				calls++
				w.Header().Set("Content-Type", "application/json")
				_ = json.NewEncoder(w).Encode(map[string]any{"status": "updated", "engine": "claude", "account_id": account, "verification_state": "verified"})
			})
			previousTerminal := lifecycleIsTerminal
			lifecycleIsTerminal = func(int) bool { return true }
			t.Cleanup(func() { lifecycleIsTerminal = previousTerminal })
			stubRecoveryPrompt(t, tc.answers)
			var err error
			out := captureStderr(t, func() {
				err = recoverClaudeAuth(context.Background(), &config.Config{}, client, slog.New(slog.DiscardHandler), "Login expired", nil, private)
			})
			if !strings.Contains(out, "You signed in as #2, this host is bound to Private (#1).") || !strings.Contains(out, "Sign in again as Private (#1)?") {
				t.Fatalf("mismatch not explained: %q", out)
			}
			var mismatch *loginAccountMismatch
			if tc.wantErr != errors.As(err, &mismatch) || (!tc.wantErr && err != nil) || calls != len(tc.stores) {
				t.Fatalf("err = %v after %d stores", err, calls)
			}
		})
	}
}
