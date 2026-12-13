package housekeeping

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func openTestDB(path string) (*sql.DB, error) {
	db, err := sql.Open("sqlite", path)
	if err == nil {
		err = db.Ping()
	}
	return db, err
}
func TestGrokExternalFTSRemoval(t *testing.T) {
	root := t.TempDir()
	_ = fileAt(t, root, "sessions/project/"+idOld+"/events.jsonl", 40)
	summary := fileAt(t, root, "sessions/project/"+idOld+"/summary.json", 40)
	_ = os.WriteFile(summary, []byte(`{"info":{"id":"`+idOld+`"}}`), 0600)
	mt := time.Now().Add(-40 * 24 * time.Hour)
	_ = os.Chtimes(summary, mt, mt)
	p := filepath.Join(root, "sessions/session_search.sqlite")
	db, err := openTestDB(p)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE session_docs(session_id TEXT PRIMARY KEY,title TEXT,content TEXT);CREATE VIRTUAL TABLE session_docs_fts USING fts5(title,content,content='session_docs',content_rowid='rowid');INSERT INTO session_docs VALUES('` + idOld + `','old','obsolete'),('` + idKeep + `','keep','retained');INSERT INTO session_docs_fts(rowid,title,content) SELECT rowid,title,content FROM session_docs;`)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	_, err = Run(context.Background(), opts(root, "grok", testServer()))
	if err != nil {
		t.Fatal(err)
	}
	db, err = openDB(p, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	err = db.QueryRow(`SELECT count(*) FROM session_docs_fts WHERE session_docs_fts MATCH 'obsolete'`).Scan(&n)
	if err != nil || n != 0 {
		t.Fatal(n, err)
	}
	err = db.QueryRow(`SELECT count(*) FROM session_docs_fts WHERE session_docs_fts MATCH 'retained'`).Scan(&n)
	if err != nil || n != 1 {
		t.Fatal(n, err)
	}
}
func TestOpenGoalAndQueueProtection(t *testing.T) {
	root := t.TempDir()
	old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	p := filepath.Join(root, "goals_1.sqlite")
	db, err := openTestDB(p)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`CREATE TABLE thread_goals(thread_id TEXT,status TEXT);INSERT INTO thread_goals VALUES('` + idOld + `','paused')`)
	if err != nil {
		t.Fatal(err)
	}
	db.Close()
	r, err := Run(context.Background(), opts(root, "codex", testServer()))
	if err != nil || r.Protected != 1 {
		t.Fatal(r, err)
	}
	if _, err = os.Stat(old); err != nil {
		t.Fatal(err)
	}
}

func createDB(t *testing.T, path, ddl string) {
	t.Helper()
	db, err := openTestDB(path)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if _, err = db.Exec(ddl); err != nil {
		t.Fatal(err)
	}
}

// Codex 0.162.1 layout as observed on a live host (2026-10-14): only the
// columns housekeeping reads or deletes by matter.
const codex0162State = `CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,created_at INTEGER,updated_at INTEGER,is_pinned INTEGER NOT NULL DEFAULT 0);CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT,status TEXT);CREATE TABLE thread_dynamic_tools(thread_id TEXT,position INTEGER);`

func TestCodex0162LayoutWithSupersededLogsIsCleaned(t *testing.T) {
	root := t.TempDir()
	old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	createDB(t, filepath.Join(root, "state_5.sqlite"), codex0162State+`INSERT INTO threads VALUES('`+idOld+`','',0,0,0);`)
	createDB(t, filepath.Join(root, "logs_2.sqlite"), `CREATE TABLE logs(id INTEGER PRIMARY KEY,ts INTEGER,thread_id TEXT);INSERT INTO logs(thread_id) VALUES('`+idOld+`');`)
	// A pre-migration log store Codex leaves behind: never opened or modified.
	legacy := filepath.Join(root, "logs_1.sqlite")
	createDB(t, legacy, `CREATE TABLE something_else(x TEXT);`)
	before, _ := os.ReadFile(legacy)
	r, err := Run(context.Background(), opts(root, "codex", testServer()))
	if err != nil || r.Outcome != "completed" || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, old, false)
	after, _ := os.ReadFile(legacy)
	if string(before) != string(after) {
		t.Fatal("superseded database was modified")
	}
}

func TestUnsupportedNativeSchemaSkipsWithoutFailure(t *testing.T) {
	root := t.TempDir()
	old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	createDB(t, filepath.Join(root, "state_5.sqlite"), `CREATE TABLE threads(id TEXT PRIMARY KEY,updated_at INTEGER);`)
	f := testServer()
	r, err := Run(context.Background(), opts(root, "codex", f))
	if err != nil || r.Outcome != "skipped" || r.Reason != "unsupported_native_database" || !strings.Contains(r.Detail, "state_5.sqlite/threads: missing is_pinned") {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, old, true)
	var out strings.Builder
	render(&out, r)
	if !strings.Contains(out.String(), "missing is_pinned") {
		t.Fatalf("detail hidden from cron.log: %q", out.String())
	}
	// A logs_1 without a newer supported sibling is still an unknown layout.
	root = t.TempDir()
	createDB(t, filepath.Join(root, "logs_1.sqlite"), `CREATE TABLE logs(thread_id TEXT);`)
	if r, err = Run(context.Background(), opts(root, "codex", testServer())); err != nil || r.Reason != "unsupported_native_database" {
		t.Fatalf("%+v %v", r, err)
	}
}

// Codex 0.165 creates memories_v2_1.sqlite for memory-enabled profiles. It uses
// the same stage1_outputs layout as memories_1, so it is a supported database
// with the same per-thread cleanup, alone or beside the v1 file.
func TestCodexMemoriesV2DatabaseIsSupported(t *testing.T) {
	const mem = `CREATE TABLE stage1_outputs(thread_id TEXT PRIMARY KEY,summary TEXT);INSERT INTO stage1_outputs VALUES('` + idOld + `','x'),('keep-me','y');`
	for name, files := range map[string][]string{
		"v2 only": {"memories_v2_1.sqlite"},
		"both":    {"memories_1.sqlite", "memories_v2_1.sqlite"},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
			createDB(t, filepath.Join(root, "state_5.sqlite"), codex0162State+`INSERT INTO threads VALUES('`+idOld+`','',0,0,0);`)
			for _, f := range files {
				createDB(t, filepath.Join(root, f), mem)
			}
			r, err := Run(context.Background(), opts(root, "codex", testServer()))
			if err != nil || r.Outcome != "completed" || r.Deleted != 1 {
				t.Fatalf("%+v %v", r, err)
			}
			exists(t, old, false)
			for _, f := range files {
				db, err := openTestDB(filepath.Join(root, f))
				if err != nil {
					t.Fatal(err)
				}
				var n, kept int
				db.QueryRow(`SELECT count(*) FROM stage1_outputs WHERE thread_id=?`, idOld).Scan(&n)
				db.QueryRow(`SELECT count(*) FROM stage1_outputs WHERE thread_id='keep-me'`).Scan(&kept)
				db.Close()
				if n != 0 || kept != 1 {
					t.Fatalf("%s: removed-thread rows=%d, unrelated rows=%d", f, n, kept)
				}
			}
		})
	}
}

// A memories_v2_1 with a layout cxx does not know still fails closed, and a
// version we do not list (memories_v2_2) is not silently accepted.
func TestCodexMemoriesV2UnknownLayoutSkips(t *testing.T) {
	root := t.TempDir()
	old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	createDB(t, filepath.Join(root, "state_5.sqlite"), codex0162State+`INSERT INTO threads VALUES('`+idOld+`','',0,0,0);`)
	createDB(t, filepath.Join(root, "memories_v2_1.sqlite"), `CREATE TABLE stage1_outputs(id TEXT);`)
	r, err := Run(context.Background(), opts(root, "codex", testServer()))
	if err != nil || r.Outcome != "skipped" || r.Reason != "unsupported_native_database" || !strings.Contains(r.Detail, "memories_v2_1.sqlite/stage1_outputs: missing thread_id") {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, old, true)

	root = t.TempDir()
	createDB(t, filepath.Join(root, "memories_v2_2.sqlite"), `CREATE TABLE stage1_outputs(thread_id TEXT);`)
	if r, err = Run(context.Background(), opts(root, "codex", testServer())); err != nil || r.Reason != "unsupported_native_database" {
		t.Fatalf("%+v %v", r, err)
	}
}

// A database cxx does not know blocks the cleanup only while it may hold
// session data.
func TestUnknownDatabaseWithoutSessionsDoesNotBlock(t *testing.T) {
	for name, tc := range map[string]struct {
		file, ddl string
		blocks    bool
	}{
		"plain settings":         {"window-state.sqlite", `CREATE TABLE settings(key TEXT,value TEXT);INSERT INTO settings VALUES('a','` + idKeep + `')`, false},
		"empty":                  {"cache_1.sqlite", `CREATE TABLE t(a);DROP TABLE t`, false},
		"session id in a value":  {"window-state.sqlite", `CREATE TABLE settings(key TEXT,value TEXT);INSERT INTO settings VALUES('a','{"open":["` + strings.ToUpper(idOld) + `"]}')`, true},
		"session id in a blob":   {"cache_1.sqlite", `CREATE TABLE t(a BLOB);INSERT INTO t VALUES(CAST('x` + idOld + `' AS BLOB))`, true},
		"column for sessions":    {"cache_1.sqlite", `CREATE TABLE t(thread_id TEXT)`, true},
		"table for sessions":     {"cache_1.sqlite", `CREATE TABLE rollouts(id TEXT)`, true},
		"new version of a known": {"state_6.sqlite", `CREATE TABLE t(a TEXT)`, true},
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
			createDB(t, filepath.Join(root, tc.file), tc.ddl)
			before, _ := os.ReadFile(filepath.Join(root, tc.file))
			r, err := Run(context.Background(), opts(root, "codex", testServer()))
			if err != nil || (r.Reason == "unsupported_native_database") != tc.blocks || (r.Deleted == 1) == tc.blocks {
				t.Fatalf("%+v %v", r, err)
			}
			exists(t, old, tc.blocks)
			if after, _ := os.ReadFile(filepath.Join(root, tc.file)); string(after) != string(before) {
				t.Fatal("an unknown database was written to")
			}
		})
	}
}

// The desktop app's store names pinned threads and queued follow-ups.
func TestCodexDesktopStateProtectsItsThreads(t *testing.T) {
	root := t.TempDir()
	old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	pinned := fileAt(t, root, "sessions/x/rollout-date-"+idKeep+".jsonl", 40)
	queued := fileAt(t, root, "sessions/x/rollout-date-"+idChild+".jsonl", 40)
	path := filepath.Join(root, ".codex-global-state.sqlite")
	createDB(t, path, `CREATE TABLE settings(scope TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(scope,key)) WITHOUT ROWID;
		INSERT INTO settings VALUES('global','pinned-thread-ids','["`+idKeep+`"]'),('global','queued-follow-ups','{"`+idChild+`":[{}]}'),('global','electron-thread-read-state-v1','{"`+idOld+`":1}')`)
	before, _ := os.ReadFile(path)
	r, err := Run(context.Background(), opts(root, "codex", testServer()))
	if err != nil || r.Deleted != 1 || r.Protected != 2 {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, old, false)
	exists(t, pinned, true)
	exists(t, queued, true)
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Fatal("the desktop app's store was written to")
	}
}

// A desktop-app automation may run into an existing thread (target_thread_id in
// sqlite/codex.db); that thread stays, whatever its age. No real target was
// seen yet, so the id is found in the value whatever its case or prefix. A
// store where cxx cannot read the targets (no automations table, or one
// without target_thread_id) is a layout it does not know: nothing is deleted,
// the run is skipped and does not fail. The store is never written.
func TestCodexAutomationTargetThreadIsProtected(t *testing.T) {
	for name, schema := range map[string]string{
		"automations": `CREATE TABLE automations(id TEXT PRIMARY KEY,name TEXT NOT NULL,prompt TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'ACTIVE',kind TEXT NOT NULL DEFAULT 'cron',target_thread_id TEXT);
			INSERT INTO automations VALUES('a1','daily','go','ACTIVE','heartbeat','` + idKeep + `'),('a2','paused','go','PAUSED','heartbeat','thread:` + strings.ToUpper(idChild) + `'),('a3','new chat','go','ACTIVE','cron',NULL)`,
		"no target column": `CREATE TABLE automations(id TEXT PRIMARY KEY,name TEXT NOT NULL,prompt TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'ACTIVE',kind TEXT NOT NULL DEFAULT 'cron',thread TEXT);
			INSERT INTO automations VALUES('a1','daily','go','ACTIVE','heartbeat','` + idKeep + `')`,
		"no automations table": `CREATE TABLE inbox_items(id TEXT PRIMARY KEY,title TEXT)`,
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			old := fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
			target := fileAt(t, root, "sessions/x/rollout-date-"+idKeep+".jsonl", 40)
			paused := fileAt(t, root, "sessions/x/rollout-date-"+idChild+".jsonl", 40)
			path := filepath.Join(root, "sqlite", "codex.db")
			if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
				t.Fatal(err)
			}
			createDB(t, path, schema)
			before, _ := os.ReadFile(path)
			r, err := Run(context.Background(), opts(root, "codex", testServer()))
			if err != nil {
				t.Fatalf("%+v %v", r, err)
			}
			if name == "automations" {
				if r.Deleted != 1 {
					t.Fatalf("%+v", r)
				}
				exists(t, old, false)
			} else {
				if r.Deleted != 0 || r.Outcome != "skipped" || r.Reason != "unsupported_native_database" || !strings.Contains(r.Detail, "codex.db/automations") {
					t.Fatalf("%+v", r)
				}
				exists(t, old, true)
			}
			exists(t, target, true)
			exists(t, paused, true)
			if after, _ := os.ReadFile(path); string(after) != string(before) {
				t.Fatal("the desktop app's store was written to")
			}
		})
	}
}

func TestCodexTurnMetadataGoesWithItsSession(t *testing.T) {
	root := t.TempDir()
	_ = fileAt(t, root, "sessions/x/rollout-date-"+idOld+".jsonl", 40)
	_ = fileAt(t, root, "sessions/x/rollout-date-"+idKeep+".jsonl", 1)
	path := filepath.Join(root, "turn_metadata_1.sqlite")
	createDB(t, path, `CREATE TABLE turns(id INTEGER PRIMARY KEY,rollout TEXT NOT NULL,turn_id TEXT NOT NULL,position INTEGER NOT NULL);
		CREATE TABLE facts(turn INTEGER NOT NULL REFERENCES turns(id) ON DELETE CASCADE,ordinal INTEGER NOT NULL);
		INSERT INTO turns VALUES(1,'`+idOld+`','a',0),(2,'`+idKeep+`','b',0);INSERT INTO facts VALUES(1,0),(2,0)`)
	r, err := Run(context.Background(), opts(root, "codex", testServer()))
	if err != nil || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	db, err := openDB(path, false)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var turns, facts, kept int
	_ = db.QueryRow(`SELECT count(*) FROM turns`).Scan(&turns)
	_ = db.QueryRow(`SELECT count(*) FROM facts`).Scan(&facts)
	_ = db.QueryRow(`SELECT count(*) FROM turns WHERE rollout='` + idKeep + `'`).Scan(&kept)
	if turns != 1 || facts != 1 || kept != 1 {
		t.Fatal(turns, facts, kept)
	}
}
