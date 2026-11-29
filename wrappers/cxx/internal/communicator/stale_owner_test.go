package communicator

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"
)

// staleOwnerReport runs status against one stub owner, with this cxx being
// version, installed at installed, at the wall-clock time now.
func staleOwnerReport(t *testing.T, body, version string, installed, now time.Time) (line map[string]any, failed bool, warnings []string) {
	t.Helper()
	dir, err := os.MkdirTemp("", "cxl")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	saved := map[any]any{}
	registry.Range(func(k, v any) bool { saved[k] = v; registry.Delete(k); return true })
	t.Cleanup(func() {
		for k, v := range saved {
			registry.Store(k, v)
		}
	})
	const base = "https://long-stale.example"
	registry.Store(base, &endpoint{base: base, socket: ownerSocket(t, dir, "o.sock", statusBody(body))})
	t.Cleanup(func() { registry.Delete(base) })
	previousNow, previousInstalled := statusNow, installedBinaryModTime
	statusNow = func() time.Time { return now }
	installedBinaryModTime = func() (time.Time, bool) { return installed, !installed.IsZero() }
	t.Cleanup(func() { statusNow, installedBinaryModTime = previousNow, previousInstalled })
	var out bytes.Buffer
	failed, warnings = statusReportWarnings(&out, version)
	return statusLineFor(t, out.String(), base), failed, warnings
}

// Feedback a9762f0e: on a host where a clx or cdx session always runs, a
// replaced on-demand owner cannot retire and ran 0.9.209 for a day while
// status said only executable_replaced and a generic remedy. The stub is that
// owner's status: it predates every field added for this report, so how long
// it has been stale must come from what the cxx running status can see.
func TestStatusFlagsALongStaleOwnerThatReportsOnlyTheReplacedFlag(t *testing.T) {
	now := time.Date(2026, 11, 28, 17, 10, 0, 0, time.UTC)
	installed := time.Date(2026, 11, 27, 10, 10, 0, 0, time.UTC)
	body := `{"server":"https://long-stale.example","version":"0.9.209","pid":2892929,"mode":"on_demand","connected":true,"executable_replaced":true,"sessions":5}`
	line, failed, warnings := staleOwnerReport(t, body, "0.9.215", installed, now)
	if failed {
		t.Fatalf("a stale but working owner failed doctor: %v", line)
	}
	stale, _ := line["stale_owner"].(map[string]any)
	if stale["current_version"] != "0.9.215" || stale["since"] != "2026-11-27T10:10:00Z" || stale["since_source"] != "installed_binary_mtime" ||
		stale["stale_seconds"] != float64(31*3600) || stale["stale_for"] != "1d 7h" || stale["long_stale"] != true {
		t.Fatalf("status does not say how long the owner has been stale: %v", stale)
	}
	remedy, _ := stale["remedy"].(string)
	if !strings.Contains(remedy, "owner PID 2892929") || !strings.Contains(remedy, "across the whole owner") || strings.Contains(remedy, "kill ") {
		t.Fatalf("remedy lost its safety condition: %s", remedy)
	}
	if len(warnings) != 1 || stale["warning"] != warnings[0] {
		t.Fatalf("warnings %q, status %v", warnings, stale["warning"])
	}
	for _, want := range []string{"owner PID 2892929", "cxx 0.9.209", "at least 1d 7h", "cxx 0.9.215 is installed", "does not retire while", "end them", "across the whole owner"} {
		if !strings.Contains(warnings[0], want) {
			t.Fatalf("warning lacks %q: %s", want, warnings[0])
		}
	}
	if strings.Contains(warnings[0], "kill ") || strings.Contains(warnings[0], "terminate") {
		t.Fatalf("warning recommends interrupting an owner under live sessions: %s", warnings[0])
	}
}

// An owner with this change reports when it saw the replacement and which
// engines keep it from retiring; status prefers that over its own estimate.
func TestStatusUsesTheOwnersOwnReplacementTimeAndBlockers(t *testing.T) {
	now := time.Date(2026, 11, 28, 17, 10, 0, 0, time.UTC)
	body := `{"server":"https://long-stale.example","version":"0.9.218","pid":77,"mode":"on_demand","connected":true,"executable_replaced":true,
		"executable_replaced_at":"2026-11-28T03:16:00Z","retire_blocked_by":{"native_sessions":["codex","claude","secret engine"],"checked_at":"2026-11-28T17:09:45Z"}}`
	line, failed, warnings := staleOwnerReport(t, body, "0.9.219", now.Add(-time.Minute), now)
	stale, _ := line["stale_owner"].(map[string]any)
	blocked, _ := stale["retire_blocked_by"].(map[string]any)
	engines, _ := json.Marshal(blocked["native_sessions"])
	if failed || stale["since"] != "2026-11-28T03:16:00Z" || stale["since_source"] != "owner" || stale["stale_for"] != "13h 54m" || stale["long_stale"] != true || string(engines) != `["codex","claude"]` {
		t.Fatalf("stale_owner %v (failed %v)", stale, failed)
	}
	if len(warnings) != 1 || !strings.Contains(warnings[0], ", 13h 54m after") || strings.Contains(warnings[0], "at least") ||
		!strings.Contains(warnings[0], "native sessions of this user (codex, claude) run") || strings.Contains(warnings[0], "secret") {
		t.Fatalf("warning %q", warnings)
	}
}

// Only a long wait is a warning; everything short of it stays the plain
// version note, and nothing is estimated where status cannot know.
func TestStaleOwnerDurationIsOnlyClaimedWhereKnown(t *testing.T) {
	now := time.Date(2026, 11, 28, 17, 10, 0, 0, time.UTC)
	for name, tc := range map[string]struct {
		body      string
		installed time.Time
		since     any
		long      any
	}{
		"replaced minutes ago":           {`"mode":"on_demand","executable_replaced":true`, now.Add(-5 * time.Minute), "2026-11-28T17:05:00Z", nil},
		"older owner, path not replaced": {`"mode":"on_demand"`, now.Add(-48 * time.Hour), nil, nil},
		"resident":                       {`"mode":"resident","executable_replaced":true`, now.Add(-48 * time.Hour), nil, nil},
		"install time unreadable":        {`"mode":"on_demand","executable_replaced":true`, time.Time{}, nil, nil},
		"install time in the future":     {`"mode":"on_demand","executable_replaced":true`, now.Add(time.Hour), nil, nil},
		"owner time unparsable":          {`"mode":"on_demand","executable_replaced":true,"executable_replaced_at":"yesterday"`, now.Add(-2 * time.Hour), "2026-11-28T15:10:00Z", true},
	} {
		t.Run(name, func(t *testing.T) {
			body := `{"server":"https://long-stale.example","version":"0.9.209","pid":77,"connected":true,` + tc.body + `}`
			line, failed, warnings := staleOwnerReport(t, body, "0.9.215", tc.installed, now)
			stale, _ := line["stale_owner"].(map[string]any)
			if failed || stale == nil || stale["remedy"] == "" || stale["since"] != tc.since || stale["long_stale"] != tc.long {
				t.Fatalf("stale_owner %v (failed %v)", stale, failed)
			}
			if (tc.long == true) != (len(warnings) == 1) {
				t.Fatalf("warnings %q", warnings)
			}
		})
	}
}

// doctor and status print the warning on stderr, keep stdout one JSON line per
// endpoint and keep their exit status: the owner still works.
func TestDoctorPrintsTheLongStaleWarningWithoutFailing(t *testing.T) {
	now := time.Now()
	body := `{"server":"https://long-stale.example","version":"0.9.209","pid":2892929,"mode":"on_demand","connected":true,"executable_replaced":true}`
	staleOwnerReport(t, body, "0.9.215", now.Add(-26*time.Hour), now)
	for _, arg := range []string{"status", "doctor"} {
		var out, errOut bytes.Buffer
		if code := Command([]string{arg}, strings.NewReader(""), &out, &errOut, "0.9.215"); code != 0 {
			t.Fatalf("%s exited %d for a stale but working owner: %s", arg, code, errOut.String())
		}
		if !strings.Contains(errOut.String(), "communicator: warning: owner PID 2892929 still runs cxx 0.9.209, at least 1d 2h") {
			t.Fatalf("%s did not print the warning: %q", arg, errOut.String())
		}
		statusLineFor(t, out.String(), "https://long-stale.example")
	}
}

// The fully quiet gate, which an owner keeps when it cannot hand over under
// live sessions (no handover record: test binaries have none, see
// selfreplace_test.go for the live handover): a replaced owner under a native
// session keeps serving and says since when and what holds it.
func TestReplacedOwnerUnderNativeSessionsStaysAndSaysWhy(t *testing.T) {
	stubAgentsQuiet(t, false)
	image, path := installedImage(t)
	replaceByRename(t, path)
	s := &server{lastUsed: time.Now(), leases: 1, calls: map[string]*sharedCall{}, image: image}
	before := time.Now().Add(-time.Second)
	for i := 0; i < 3; i++ {
		if s.retireIfReplaced(func() { t.Fatal("retired under a running native session") }) {
			t.Fatal("retired under a running native session")
		}
	}
	if s.draining.Load() || s.terminating.Load() {
		t.Fatal("a waiting owner must keep admitting work")
	}
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest("GET", "http://communicator.local/_comm/status", nil))
	var status struct {
		Replaced   bool   `json:"executable_replaced"`
		ReplacedAt string `json:"executable_replaced_at"`
		StartedAt  string `json:"started_at"`
		Blocked    struct {
			Engines   []string `json:"native_sessions"`
			CheckedAt string   `json:"checked_at"`
		} `json:"retire_blocked_by"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	at, err := time.Parse(time.RFC3339, status.ReplacedAt)
	if !status.Replaced || err != nil || at.Before(before.Truncate(time.Second)) || at.After(time.Now()) {
		t.Fatalf("status does not say when the replacement was seen: %s", rec.Body.String())
	}
	if strings.Join(status.Blocked.Engines, ",") != "codex,claude" || status.Blocked.CheckedAt == "" || status.StartedAt == "" {
		t.Fatalf("status does not say what keeps the owner from retiring: %s", rec.Body.String())
	}

	// The engines are gone on the next probe: the gate opens as before.
	stubAgentsQuiet(t, true)
	s.mu.Lock()
	s.replacedProbedAt = time.Time{}
	s.mu.Unlock()
	retired := false
	if !s.retireIfReplaced(func() { retired = true }) || !retired {
		t.Fatal("a replaced owner did not retire once the native sessions ended")
	}
}

// An owner that hands over by itself (it reports handover_due_by) needs no
// operator action; the "let the sessions end" remedy is only for owners that
// predate that or report handover_suppressed. Past its own deadline the
// warning says so instead of blaming the sessions.
func TestStaleOwnerThatHandsOverByItselfNeedsNoRemedy(t *testing.T) {
	now := time.Date(2026, 11, 29, 12, 0, 0, 0, time.UTC)
	due := `{"server":"https://long-stale.example","version":"0.9.221","pid":88,"mode":"on_demand","connected":true,"executable_replaced":true,
		"executable_replaced_at":"%s","handover_due_by":"%s","retire_blocked_by":{"native_sessions":["claude"],"checked_at":"2026-11-29T11:59:50Z"}}`
	line, failed, warnings := staleOwnerReport(t, fmt.Sprintf(due, "2026-11-29T11:58:00Z", "2026-11-29T12:08:00Z"), "0.9.222", now, now)
	stale, _ := line["stale_owner"].(map[string]any)
	remedy, _ := stale["remedy"].(string)
	if failed || len(warnings) != 0 || stale["handover_due_by"] != "2026-11-29T12:08:00Z" || !strings.HasPrefix(remedy, "nothing to do") || !strings.Contains(remedy, "2026-11-29T12:08:00Z") {
		t.Fatalf("stale_owner %v warnings %q", stale, warnings)
	}

	line, _, warnings = staleOwnerReport(t, fmt.Sprintf(due, "2026-11-29T10:00:00Z", "2026-11-29T10:10:00Z"), "0.9.222", now, now)
	stale, _ = line["stale_owner"].(map[string]any)
	if len(warnings) != 1 || stale["long_stale"] != true || !strings.Contains(warnings[0], "due to hand over by itself by 2026-11-29T10:10:00Z") || strings.Contains(warnings[0], "end them") {
		t.Fatalf("warning %q", warnings)
	}

	suppressed := `{"server":"https://long-stale.example","version":"0.9.221","pid":88,"mode":"on_demand","connected":true,"executable_replaced":true,
		"executable_replaced_at":"2026-11-29T10:00:00Z","handover_suppressed":"already_handed_over"}`
	line, _, warnings = staleOwnerReport(t, suppressed, "0.9.222", now, now)
	stale, _ = line["stale_owner"].(map[string]any)
	if remedy, _ := stale["remedy"].(string); strings.HasPrefix(remedy, "nothing to do") || len(warnings) != 1 || !strings.Contains(warnings[0], "end them") {
		t.Fatalf("a suppressed owner lost the quiet-gate remedy: %v %q", stale, warnings)
	}
}
