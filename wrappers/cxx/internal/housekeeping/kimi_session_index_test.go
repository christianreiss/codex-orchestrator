package housekeeping

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// Kimi 2.10 keeps its derived session index in database/session-index-v5.sqlite
// (plus -wal and -shm); 2.9 kept it under cache/query-store. Removing a session
// drops every derived index of both layouts and leaves other database files.
func TestKimiRemovalDropsDerivedSessionIndexesOfBothLayouts(t *testing.T) {
	root := t.TempDir()
	old := fileAt(t, root, "sessions/project/"+kimiOld+"/agents/main/wire.jsonl", 40)
	for _, id := range []string{kimiOld, kimiKeep} {
		state := fileAt(t, root, "sessions/project/"+id+"/state.json", 40)
		_ = os.WriteFile(state, []byte(`{"id":"`+id+`","version":2}`), 0600)
		mt := time.Now().Add(-40 * 24 * time.Hour)
		_ = os.Chtimes(state, mt, mt)
	}
	derived := []string{"sessions/.index-cache/scan.json", "cache/query-store/q.db",
		"database/session-index-v5.sqlite", "database/session-index-v5.sqlite-wal", "database/session-index-v5.sqlite-shm"}
	for _, rel := range derived {
		fileAt(t, root, rel, 1)
	}
	other := fileAt(t, root, "database/unrelated.sqlite", 1)
	r, err := Run(context.Background(), opts(root, "kimi", testServer()))
	if err != nil || r.Deleted != 2 {
		t.Fatalf("run %+v %v", r, err)
	}
	exists(t, old, false)
	for _, rel := range derived {
		exists(t, filepath.Join(root, rel), false)
	}
	exists(t, other, true)
}
