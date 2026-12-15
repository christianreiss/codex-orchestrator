package housekeeping

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// kimiSessionAt lays out a session the way Kimi Code 2.10 stores it:
// sessions/wd_<slug>_<sha12>/session_<UUID>/ with state.json and the main
// agent's wire.jsonl. custom is the state's "custom" object, or "".
func kimiSessionAt(t *testing.T, root, id, custom string, age int) string {
	t.Helper()
	dir := "sessions/wd_proj_abcdef123456/" + id
	fileAt(t, root, dir+"/agents/main/wire.jsonl", age)
	state := `{"id":"` + id + `","version":2`
	if custom != "" {
		state += `,"custom":` + custom
	}
	path := filepath.Join(root, dir, "state.json")
	if err := os.WriteFile(path, []byte(state+"}"), 0600); err != nil {
		t.Fatal(err)
	}
	mt := time.Now().Add(-time.Duration(age) * 24 * time.Hour)
	if err := os.Chtimes(path, mt, mt); err != nil {
		t.Fatal(err)
	}
	return filepath.Join(root, dir)
}

// Kimi Code names a session session_<UUID> (its directory, state.json id and
// index entry alike). Housekeeping used to accept only a bare UUID, so it saw
// no Kimi session at all and reported a completed run with nothing in it.
func TestKimiSessionsAreSeenAndRemovedUnderTheirNativeName(t *testing.T) {
	root := t.TempDir()
	parent := kimiSessionAt(t, root, kimiOld, "", 400)
	child := kimiSessionAt(t, root, "session_"+idChild, `{"parent_session_id":"`+kimiOld+`","child_session_kind":"child"}`, 400)
	keep := kimiSessionAt(t, root, kimiKeep, "", 1)
	// Migrated (kimi-cli) and imported sessions are ses_<…>: left alone.
	migrated := kimiSessionAt(t, root, "ses_"+idOld, "", 400)
	index := filepath.Join(root, "session_index.jsonl")
	lines := ""
	for _, id := range []string{kimiOld, "session_" + idChild, kimiKeep, "ses_" + idOld} {
		lines += `{"sessionId":"` + id + `","sessionDir":"x","workDir":"/w"}` + "\n"
	}
	if err := os.WriteFile(index, []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}

	f := testServer()
	o := opts(root, "kimi", f)
	o.DryRun = true
	r, err := Run(context.Background(), o)
	if err != nil || r.Candidates != 1 || r.BytesBefore == 0 || strings.Join(r.IDs, ",") != kimiOld+",session_"+idChild {
		t.Fatalf("dry run %+v %v", r, err)
	}

	o.DryRun = false
	r, err = Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 1 || r.FreedBytes == 0 {
		t.Fatalf("run %+v %v", r, err)
	}
	exists(t, parent, false)
	exists(t, child, false)
	exists(t, keep, true)
	exists(t, migrated, true)
	exists(t, filepath.Join(root, ".cxx-housekeeping/journal.json"), false)
	raw, err := os.ReadFile(index)
	if err != nil {
		t.Fatal(err)
	}
	if got := string(raw); strings.Contains(got, kimiOld) || strings.Contains(got, idChild) || !strings.Contains(got, kimiKeep) || !strings.Contains(got, "ses_"+idOld) {
		t.Fatalf("session index after the run:\n%s", got)
	}
}

// A fleet binding names the Kimi session as the server stores it, with its
// prefix; a pin may name it by its UUID alone.
func TestKimiFleetBindingAndPinMatchTheNativeName(t *testing.T) {
	root := t.TempDir()
	bound := kimiSessionAt(t, root, kimiOld, "", 400)
	pinned := kimiSessionAt(t, root, kimiKeep, "", 400)
	f := testServer()
	f.p.IDs = []string{kimiOld}
	if err := Pin(root, "kimi", idKeep, true); err != nil {
		t.Fatal(err)
	}
	r, err := Run(context.Background(), opts(root, "kimi", f))
	if err != nil || r.Deleted != 0 || r.Protected != 2 {
		t.Fatalf("run %+v %v", r, err)
	}
	exists(t, bound, true)
	exists(t, pinned, true)
	if err := Pin(root, "kimi", "ses_"+idOld, true); err == nil {
		t.Fatal("a pin outside the Kimi session form was accepted")
	}
}

// A run interrupted after it moved a Kimi session is finished by the next
// one: the journal names the session with its prefix.
func TestKimiJournalWithNativeNamesRecovers(t *testing.T) {
	root := t.TempDir()
	dir := kimiSessionAt(t, root, kimiOld, "", 400)
	f := testServer()
	o := opts(root, "kimi", f)
	calls := 0
	o.Busy = func(string) (bool, error) {
		calls++
		// The checks up to the move pass (two before the reservation, one
		// before and one per moved file); the one before the index cleanup
		// reports a starting process.
		return calls > 5, nil
	}
	if _, err := Run(context.Background(), o); err == nil {
		t.Fatal("interrupted run reported no error")
	}
	exists(t, filepath.Join(root, ".cxx-housekeeping/journal.json"), true)
	o.Busy = idle
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "recovered" || r.Deleted != 1 {
		t.Fatalf("recovery %+v %v", r, err)
	}
	exists(t, dir, false)
	exists(t, filepath.Join(root, ".cxx-housekeeping/journal.json"), false)
}
