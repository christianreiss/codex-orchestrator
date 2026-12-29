package communicator

import (
	"encoding/json"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func uploadJob(root string) syncJob {
	return syncJob{Engine: "claude", Config: filepath.Join(root, "clx.json"), Env: map[string]string{"HOME": root},
		AuthPath: filepath.Join(root, ".claude", ".credentials.json"), UploadOnly: true}
}

func registerTestJob(t *testing.T, s *server, job syncJob) (string, bool) {
	t.Helper()
	raw, _ := json.Marshal([]syncJob{job})
	ids, fresh, err := s.registerJobs(httptest.NewRequest("POST", "/_comm/lease", strings.NewReader(string(raw))))
	if err != nil {
		t.Fatal(err)
	}
	return ids[0], fresh
}

// The starting wrapper (Auth) is the only watcher while it lives. Once it is
// gone, the job of the still living MCP adapter takes over, due at once.
func TestUploadWatchTakesOverWhenTheStartingWrapperIsGone(t *testing.T) {
	root := t.TempDir()
	s := &server{fallback: true, jobs: map[string]syncJob{}, jobRefs: map[string]int{}}
	upload := uploadJob(root)
	wrapper := upload
	wrapper.UploadOnly, wrapper.Auth = false, true
	id, _ := registerTestJob(t, s, wrapper)
	if _, fresh := registerTestJob(t, s, upload); !fresh {
		t.Fatal("a new upload watch did not wake the scheduler")
	}
	plan := s.syncPlanLocked()
	if len(plan.jobs) != 1 || !plan.jobs[scopeID(wrapper)].Auth {
		t.Fatalf("both watch the same login: %+v", plan.jobs)
	}
	delete(s.jobs, id)
	plan = s.syncPlanLocked()
	if len(plan.jobs) != 1 || !plan.jobs[stateID(upload)].UploadOnly {
		t.Fatalf("nobody watches the login: %+v", plan.jobs)
	}
	if len(plan.contentOwner) != 0 {
		t.Fatal("an upload watch must never own content work")
	}
	if delay, scheduled := s.nextSyncWake(true); !scheduled || delay != 0 {
		t.Fatalf("upload pass not due: delay=%s scheduled=%v", delay, scheduled)
	}
	// The server asking for this login makes a waiting upload pass due again.
	state := s.stateLocked(upload)
	state.nextAuth = time.Now().Add(time.Hour)
	s.invalidateAuth("claude", 0)
	if !state.nextAuth.IsZero() {
		t.Fatal("auth_changed did not reach the upload watch")
	}
}

func TestUploadScopeIsClaudeOrCodexWithoutAuth(t *testing.T) {
	good := uploadJob(t.TempDir())
	if err := validateJob(good); err != nil {
		t.Fatal(err)
	}
	both, grok, noPath := good, good, good
	both.Auth = true
	grok.Engine, grok.AuthPath = "grok", filepath.Join(good.Env["HOME"], ".grok", "auth.json")
	noPath.AuthPath = ""
	for _, job := range []syncJob{both, grok, noPath} {
		if validateJob(job) == nil {
			t.Fatalf("accepted %+v", job)
		}
	}
}

func TestUploadResultRetriesOnlyWithoutAnAnswer(t *testing.T) {
	http := func(status int, code string) *SyncError {
		raw, _ := json.Marshal(map[string]any{"StatusCode": status, "Code": code})
		return &SyncError{Message: "x", HTTP: raw}
	}
	for _, tc := range []struct {
		err     *SyncError
		refused bool
		retry   bool
	}{
		{nil, false, false}, {&SyncError{Message: "x"}, false, true}, {&SyncError{Message: "x"}, true, false},
		{http(422, ""), false, false}, {http(403, ""), false, false}, {http(429, ""), false, true}, {http(503, ""), false, true},
		{http(409, "communicator_outcome_unknown"), false, true},
	} {
		out := UploadResult(tc.err, tc.refused)
		if (out.Error != nil) != tc.retry || PendingSettled(out, true) == tc.retry && !(tc.err != nil && len(tc.err.HTTP) > 0) {
			t.Fatalf("%+v refused=%v: %+v", tc.err, tc.refused, out)
		}
	}
}
