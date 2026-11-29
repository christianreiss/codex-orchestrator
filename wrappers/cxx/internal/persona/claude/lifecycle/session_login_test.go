package lifecycle

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// loginServer answers session syncs: a store is filed under the account
// filed() names (0: an answer without account information), a retrieve is
// answered valid for the bound account.
type loginServer struct {
	mu     sync.Mutex
	stores int
	filed  func() map[string]any
	// retrieve, when set, answers retrieves instead (the whole answer).
	retrieve func() map[string]any
}

func (s *loginServer) fileUnder(filed func() map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.filed = filed
}

func (s *loginServer) answerRetrieves(answer func() map[string]any) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.retrieve = answer
}

func (s *loginServer) handler(t *testing.T) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(req.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		answer := map[string]any{"verification_state": "verified", "canonical_digest": strings.Repeat("c", 64), "account_pool": true}
		if body["command"] == "store" {
			s.mu.Lock()
			s.stores++
			s.mu.Unlock()
			answer["status"] = "updated"
			s.mu.Lock()
			filed := s.filed
			s.mu.Unlock()
			for k, v := range filed() {
				answer[k] = v
			}
		} else {
			s.mu.Lock()
			retrieve := s.retrieve
			s.mu.Unlock()
			if retrieve != nil {
				answer = retrieve()
			} else {
				answer["status"] = "valid"
				answer["account_id"] = 1
			}
		}
		_ = json.NewEncoder(w).Encode(answer)
	}
}

func (s *loginServer) storeCount() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.stores
}

// boundLoginClient is a session client whose scope is bound to Private (#1).
func boundLoginClient(t *testing.T, server *loginServer) *orchestrator.Client {
	t.Helper()
	path, _ := claude.AuthPath()
	client := sessionClient(t, server.handler(t))
	client.Pool = accountpool.Load("claude", path, client.BaseURL)
	client.Pool.AccountID = 1
	client.Pool.AccountLabel = "Private"
	client.Pool.SessionID = "session-login-test"
	return client
}

// nativeLogin writes credentials Claude Code wrote itself (a /login or a
// rotation): unacknowledged, so the next session sync uploads them.
func nativeLogin(t *testing.T, token string) {
	t.Helper()
	path, _ := claude.AuthPath()
	if err := os.WriteFile(path, sessionPayload(token, time.Now()), 0o600); err != nil {
		t.Fatal(err)
	}
}

// forgetAcknowledgement drops the generation sidecar, so the same native
// generation is offered again (an acknowledgement that never persisted).
func forgetAcknowledgement(t *testing.T) {
	t.Helper()
	home, _ := os.UserHomeDir()
	if err := os.Remove(filepath.Join(home, ".clx", "auth", "generation.json")); err != nil {
		t.Fatal(err)
	}
}

// replaceNotice puts an unrelated credential notice in the one-slot mailbox,
// so a repeated login notice would show.
func replaceNotice(t *testing.T) {
	t.Helper()
	sum := sha256.Sum256([]byte(t.Name() + time.Now().String()))
	if err := authnotice.Publish("claude", hex.EncodeToString(sum[:])); err != nil {
		t.Fatal(err)
	}
}

func syncOnce(t *testing.T, client *orchestrator.Client) SessionAuthSyncResult {
	t.Helper()
	result, err := SyncSessionAuth(context.Background(), client, nil)
	if err != nil {
		t.Fatalf("session sync: result=%+v err=%v", result, err)
	}
	return result
}

func work() map[string]any { return map[string]any{"account_id": 2, "account_label": "Work"} }

func TestInSessionLoginOfAnotherAccountIsNoticedOnce(t *testing.T) {
	sessionFixture(t)
	server := &loginServer{filed: work}
	client := boundLoginClient(t, server)
	// The bound account's own state is confirmed first (a valid retrieve).
	syncOnce(t, client)
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("notice before any login: %q", n.Detail)
	}

	nativeLogin(t, "work-login")
	result := syncOnce(t, client)
	if !result.Uploaded {
		t.Fatalf("login not uploaded: %+v", result)
	}
	notice := pendingNotice(t)
	for _, want := range []string{"signed in as Work (#2)", "bound to Private (#1)", "sign in as Private (#1)", "clx accounts use 2"} {
		if !strings.Contains(notice.Detail, want) {
			t.Fatalf("notice %q lacks %q", notice.Detail, want)
		}
	}
	if notice.Generation != result.Generation.Digest {
		t.Fatalf("notice keyed on %s, want the uploaded generation %s", notice.Generation, result.Generation.Digest)
	}

	// The same generation offered again says nothing new.
	replaceNotice(t)
	forgetAcknowledgement(t)
	syncOnce(t, client)
	if server.storeCount() != 2 {
		t.Fatalf("stores = %d, want the same generation offered twice", server.storeCount())
	}
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("repeated sync of the same login noticed again: %q", n.Detail)
	}

	// Claude Code rotating the other login is no new sign-in either.
	nativeLogin(t, "work-rotated")
	syncOnce(t, client)
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("rotation of the other login noticed: %q", n.Detail)
	}
	if client.Pool.AccountID != 1 {
		t.Fatalf("binding moved to %d; a login must not switch the scope", client.Pool.AccountID)
	}
}

func TestInSessionLoginNoticeSaysWhenTheAccountWasEnrolled(t *testing.T) {
	sessionFixture(t)
	server := &loginServer{filed: func() map[string]any {
		return map[string]any{"account_id": 7, "account_label": "new@example.com", "account_created": true}
	}}
	client := boundLoginClient(t, server)
	nativeLogin(t, "new-login")
	syncOnce(t, client)
	if n := pendingNotice(t); !strings.Contains(n.Detail, "enrolled it as new@example.com (#7)") || !strings.Contains(n.Detail, "bound to Private (#1)") {
		t.Fatalf("notice = %q", n.Detail)
	}
}

func TestBoundAccountRotationIsNoLoginNotice(t *testing.T) {
	sessionFixture(t)
	client := boundLoginClient(t, &loginServer{filed: func() map[string]any { return map[string]any{"account_id": 1, "account_label": "Private"} }})
	nativeLogin(t, "private-rotated")
	if result := syncOnce(t, client); !result.Uploaded {
		t.Fatalf("rotation not uploaded: %+v", result)
	}
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("own rotation noticed: %q", n.Detail)
	}
	// A sign-in with another account after it is noticed.
	nativeLogin(t, "work-login")
	client2 := boundLoginClient(t, &loginServer{filed: work})
	syncOnce(t, client2)
	if n := pendingNotice(t); !strings.Contains(n.Detail, "Work (#2)") {
		t.Fatalf("login after a rotation not noticed: %q", n.Detail)
	}
}

func TestStoreAnswerWithoutAccountIsNoLoginNotice(t *testing.T) {
	sessionFixture(t)
	client := boundLoginClient(t, &loginServer{filed: func() map[string]any { return nil }})
	nativeLogin(t, "unknown-login")
	if result := syncOnce(t, client); !result.Uploaded {
		t.Fatalf("login not uploaded: %+v", result)
	}
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("answer without account noticed: %q", n.Detail)
	}
}

// After a committed switch whose write is outstanding the file still holds
// the account the scope left. Its rotation is filed under that account and
// is no sign-in: neither with the left account on record nor, without any
// record, while the repair flag is set.
func TestLeftAccountRotationIsNoLoginNotice(t *testing.T) {
	t.Run("recorded", func(t *testing.T) {
		sessionFixture(t)
		server := &loginServer{filed: work}
		client := boundLoginClient(t, server)
		// The file is confirmed as account 2's while the scope is bound to it.
		client.Pool.AccountID = 2
		nativeLogin(t, "work-login")
		syncOnce(t, client)
		// The scope moves to account 1; the write has not happened yet.
		client.Pool.AccountID = 1
		nativeLogin(t, "work-rotated")
		syncOnce(t, client)
		if n := pendingNotice(t); n.Detail != "" {
			t.Fatalf("left account's rotation noticed: %q", n.Detail)
		}
	})
	// A switch written mid-turn: the file was confirmed as the new
	// account's (a sync ran after the write), then a refresh of the account
	// left, already in flight, saved its login over it.
	t.Run("late rotation after a mid-turn switch", func(t *testing.T) {
		sessionFixture(t)
		server := &loginServer{filed: work}
		client := boundLoginClient(t, server)
		client.Pool.AccountID = 2
		nativeLogin(t, "work-login")
		syncOnce(t, client)
		// Switched to account 1 and written; a sync confirms it.
		client.Pool.AccountID = 1
		if err := claude.RecordLeftAccount(context.Background(), 2, time.Now()); err != nil {
			t.Fatal(err)
		}
		nativeLogin(t, "private-written")
		server.fileUnder(func() map[string]any { return map[string]any{"account_id": 1, "account_label": "Private"} })
		syncOnce(t, client)
		if got, _ := claude.FiledAccount(context.Background()); got != 1 {
			t.Fatalf("fixture: filed account %d, want 1", got)
		}
		replaceNotice(t)
		server.fileUnder(work)
		nativeLogin(t, "work-late-refresh")
		syncOnce(t, client)
		if n := pendingNotice(t); strings.Contains(n.Detail, "signed in as") {
			t.Fatalf("late rotation of the account left noticed as a sign-in: %q", n.Detail)
		}
		// Past the grace period the same login is a sign-in again.
		if err := claude.RecordLeftAccount(context.Background(), 2, time.Now().Add(-2*leftAccountGrace)); err != nil {
			t.Fatal(err)
		}
		nativeLogin(t, "private-again")
		server.fileUnder(func() map[string]any { return map[string]any{"account_id": 1, "account_label": "Private"} })
		syncOnce(t, client)
		server.fileUnder(work)
		nativeLogin(t, "work-signed-in")
		syncOnce(t, client)
		if n := pendingNotice(t); !strings.Contains(n.Detail, "signed in as Work (#2)") {
			t.Fatalf("a real sign-in after the grace period was not noticed: %q", n.Detail)
		}
	})
	t.Run("repair pending", func(t *testing.T) {
		sessionFixture(t)
		client := boundLoginClient(t, &loginServer{filed: work})
		client.Pool.MarkRepair()
		nativeLogin(t, "work-rotated")
		syncOnce(t, client)
		if n := pendingNotice(t); n.Detail != "" {
			t.Fatalf("rotation under a pending repair noticed: %q", n.Detail)
		}
	})
}

// The communicator worker runs the same sync with a pool loaded from the
// binding file, in a fresh client per job.
func TestCommunicatorWorkerNoticesInSessionLoginOfAnotherAccount(t *testing.T) {
	sessionFixture(t)
	t.Setenv("CXX_COMMUNICATOR_SYNC", "1")
	server := &loginServer{filed: work}
	cfg := workerConfig(t, server.handler(t))
	path, _ := claude.AuthPath()
	sum := sha256.Sum256([]byte(cfg.Orchestrator.BaseURL))
	binding := filepath.Join(filepath.Dir(path), ".cxx-account-"+hex.EncodeToString(sum[:8])+".json")
	if err := os.WriteFile(binding, []byte(`{"account_id":1,"account_label":"Private"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	nativeLogin(t, "work-login")
	req := communicator.SyncRequest{Operation: "auth"}
	req.Job.AccountID, req.Job.SessionID = 1, "session-login-worker"
	if out := CommunicatorWork(context.Background(), cfg, req); out.Error != nil || !out.Uploaded {
		t.Fatalf("worker result = %+v", out)
	}
	if n := pendingNotice(t); !strings.Contains(n.Detail, "signed in as Work (#2)") || !strings.Contains(n.Detail, "bound to Private (#1)") {
		t.Fatalf("worker notice = %q", n.Detail)
	}
	replaceNotice(t)
	if out := CommunicatorWork(context.Background(), cfg, req); out.Error != nil {
		t.Fatalf("second pass = %+v", out)
	}
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("second worker pass noticed again: %q", n.Detail)
	}
}

// The real next pull after the login: the server answers for the bound
// account, names the login as account 2's (presented_account_id) and sends
// the bound head. With a session running the sync keeps its mismatch error
// and repair flag (what flushAccountAuth and the turn gate rely on), the
// login notice is neither replaced nor repeated, and the login's own
// rotation afterwards stays silent.
func TestPresentedMismatchAfterTheLoginKeepsTheRepairPathAndOneNotice(t *testing.T) {
	sessionFixture(t)
	previous := scopeInUse
	scopeInUse = func(*orchestrator.Client) bool { return true }
	t.Cleanup(func() { scopeInUse = previous })
	server := &loginServer{filed: work}
	client := boundLoginClient(t, server)
	syncOnce(t, client)
	nativeLogin(t, "work-login")
	syncOnce(t, client)
	first := pendingNotice(t)
	if !strings.Contains(first.Detail, "Work (#2)") {
		t.Fatalf("login not noticed: %q", first.Detail)
	}
	bound := sessionPayload("private-head", time.Now().Add(-time.Hour))
	server.answerRetrieves(func() map[string]any {
		return map[string]any{"status": "outdated", "auth": bound, "account_id": 1, "presented_account_id": 2,
			"canonical_digest": strings.Repeat("b", 64), "verification_state": "verified"}
	})
	_, err := SyncSessionAuth(context.Background(), client, nil)
	var mismatch *BoundAccountMismatch
	if !errors.As(err, &mismatch) || mismatch.BoundAccountID != 1 || mismatch.PresentedAccountID != 2 {
		t.Fatalf("err = %v, want the bound-account mismatch", err)
	}
	if !client.Pool.RepairPending() {
		t.Fatal("repair not flagged for the turn gate")
	}
	if n := pendingNotice(t); n != first {
		t.Fatalf("notice changed by the mismatch pass: %+v, want %+v", n, first)
	}
	replaceNotice(t)
	nativeLogin(t, "work-rotated")
	syncOnce(t, client)
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("rotation of the other login under repair noticed: %q", n.Detail)
	}
}

// The bound account's head is failed (the case a dead-clear notice sends
// users to /login for): the pull answers unverified, nothing is written back,
// and the other login's rotation stays silent.
func TestUnverifiedBoundHeadAfterTheLoginStaysSilentOnRotation(t *testing.T) {
	sessionFixture(t)
	server := &loginServer{filed: work}
	client := boundLoginClient(t, server)
	syncOnce(t, client)
	nativeLogin(t, "work-login")
	syncOnce(t, client)
	if n := pendingNotice(t); !strings.Contains(n.Detail, "Work (#2)") {
		t.Fatalf("login not noticed: %q", n.Detail)
	}
	server.answerRetrieves(func() map[string]any {
		return map[string]any{"status": "outdated", "account_id": 1, "verification_state": "failed"}
	})
	if _, err := SyncSessionAuth(context.Background(), client, nil); !errors.Is(err, ErrSessionAuthUnverified) {
		t.Fatalf("err = %v, want unverified", err)
	}
	replaceNotice(t)
	nativeLogin(t, "work-rotated")
	syncOnce(t, client)
	if n := pendingNotice(t); n.Detail != "" {
		t.Fatalf("rotation of the other login noticed: %q", n.Detail)
	}
}
