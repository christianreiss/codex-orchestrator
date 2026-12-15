package housekeeping

import (
	"context"
	"encoding/json"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// claudeExtras writes what Claude Code keeps per session outside its project
// folder, named by the session id: edit backups, the session environment
// (often an empty folder), the task list, the debug log and, from older
// versions, todo lists of the session and its subagents.
func claudeExtras(t *testing.T, root, id string, age int) {
	t.Helper()
	for _, p := range []string{
		"file-history/" + id + "/3f2a@v1",
		"file-history/" + id + "/3f2a@v2",
		"session-env/" + id + "/hook-1.sh",
		"tasks/" + id + "/.highwatermark",
		"tasks/" + id + "/.lock",
		"debug/" + id + ".txt",
		"todos/" + id + "-agent-" + id + ".json",
		"todos/" + id + "-agent-" + idChild + ".json",
	} {
		fileAt(t, root, p, age)
	}
	if err := os.MkdirAll(filepath.Join(root, "session-env", id, "empty"), 0700); err != nil {
		t.Fatal(err)
	}
}

// homeTree is every file and folder below the per-session places.
func homeTree(t *testing.T, root string) map[string]string {
	t.Helper()
	out := map[string]string{}
	for _, dir := range []string{"projects", "file-history", "session-env", "tasks", "debug", "todos"} {
		err := filepath.WalkDir(filepath.Join(root, dir), func(path string, d fs.DirEntry, err error) error {
			if os.IsNotExist(err) {
				return nil
			}
			if err != nil {
				return err
			}
			rel, _ := filepath.Rel(root, path)
			if d.IsDir() {
				out[rel+"/"] = ""
				return nil
			}
			st, err := d.Info()
			if err != nil {
				return err
			}
			raw, err := os.ReadFile(path)
			out[rel] = st.ModTime().UTC().String() + string(raw)
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	return out
}

// Claude Code prunes these itself only after cleanupPeriodDays, which clx sets
// to ten years: a removed session must take all of them along.
func TestClaudeRemovesEveryArtifactOfASession(t *testing.T) {
	root := t.TempDir()
	for _, id := range []string{idOld, idKeep, idOther} {
		claudeSession(t, root, id, 40)
		claudeExtras(t, root, id, 40)
	}
	// An unrelated debug log and todo list share the folders.
	fileAt(t, root, "debug/notes.txt", 40)
	fileAt(t, root, "todos/"+idOther+"x-agent-"+idOld+".json", 40)
	before := homeTree(t, root)
	f := testServer()
	o := claudeOpts(root, f, func() liveSessions { return open(idKeep, idOther) })
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 1 || r.FreedBytes != r.CandidateBytes {
		t.Fatalf("%+v %v", r, err)
	}
	// Three bundle files plus eight extras, each "{}\n" or a one-line JSON.
	if r.FreedBytes < 11*3 {
		t.Fatalf("freed %d bytes, the extras are not counted", r.FreedBytes)
	}
	after := homeTree(t, root)
	for path := range after {
		if strings.Contains(path, idOld) && !strings.HasPrefix(path, "todos/"+idOther+"x") {
			t.Fatalf("left behind: %s", path)
		}
	}
	maps.DeleteFunc(before, func(path, _ string) bool {
		return strings.Contains(path, idOld) && !strings.HasPrefix(path, "todos/"+idOther+"x")
	})
	if !maps.Equal(before, after) {
		t.Fatalf("other files changed:\n%v\n%v", before, after)
	}
	noLeftovers(t, root)
}

// A session resumed while it is set aside comes back with all of its files and folders.
func TestClaudeArtifactsComeBackWithTheSession(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeExtras(t, root, idOld, 40)
	before := homeTree(t, root)
	f, live := testServer(), open()
	o := claudeOpts(root, f, func() liveSessions { return live })
	o.setAside = func() {
		for path := range homeTree(t, root) {
			if strings.Contains(path, idOld) {
				t.Errorf("not set aside: %s", path)
			}
		}
		live = open(idOld)
	}
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	if after := homeTree(t, root); !maps.Equal(before, after) {
		t.Fatalf("before %v\nafter %v", before, after)
	}
	noLeftovers(t, root)
}

// An extra of one session that is a link or not a regular file keeps only
// that session; the run goes on for the others.
func TestClaudeUnsafeArtifactKeepsOnlyItsSession(t *testing.T) {
	outside := fileAt(t, t.TempDir(), "secret", 40)
	for name, link := range map[string]string{
		"link inside the edit backups": "file-history/" + idOld + "/3f2a@v3",
		"debug log is a link":          "debug/" + idOld + ".txt",
		"todo list is a link":          "todos/" + idOld + "-agent-" + idChild + ".json",
		// The session's own folder below projects/ (HK-04) and its transcript.
		"link inside the session folder": "projects/p/" + idOld + "/tool-results/b.txt",
		"transcript is a link":           "projects/p/" + idOld + ".jsonl",
	} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			for _, id := range []string{idOld, idOther} {
				claudeSession(t, root, id, 40)
				claudeExtras(t, root, id, 40)
			}
			_ = os.Remove(filepath.Join(root, link))
			if err := os.Symlink(outside, filepath.Join(root, link)); err != nil {
				t.Fatal(err)
			}
			r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
			if err != nil || r.Outcome != "completed" || r.Deleted != 1 || len(r.IDs) != 1 || r.IDs[0] != idOther {
				t.Fatalf("%+v %v", r, err)
			}
			held := false
			for _, h := range r.Held {
				held = held || h.Reason == "unsafe_native_artifact" && h.Sessions == 1
			}
			if !held {
				t.Fatalf("the session is not held for its unsafe artifact: %+v", r.Held)
			}
			if _, err := os.Lstat(filepath.Join(root, "projects/p", idOld+".jsonl")); err != nil {
				t.Fatal(err)
			}
			exists(t, filepath.Join(root, "projects/p", idOther+".jsonl"), false)
			exists(t, outside, true)
			noLeftovers(t, root)
		})
	}
}

// A per-session folder that is itself a link (debug, todos) is left alone:
// the sessions are cleaned, the files behind the link stay.
func TestClaudeLinkedArtifactFolderIsLeftAlone(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeExtras(t, root, idOld, 40)
	elsewhere := t.TempDir()
	for _, dir := range []string{"debug", "todos"} {
		if err := os.Rename(filepath.Join(root, dir), filepath.Join(elsewhere, dir)); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(filepath.Join(elsewhere, dir), filepath.Join(root, dir)); err != nil {
			t.Fatal(err)
		}
	}
	r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
	if err != nil || r.Outcome != "completed" || r.Deleted != 1 {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, filepath.Join(root, "projects/p", idOld+".jsonl"), false)
	exists(t, filepath.Join(root, "file-history", idOld), false)
	exists(t, filepath.Join(elsewhere, "debug", idOld+".txt"), true)
	exists(t, filepath.Join(elsewhere, "todos", idOld+"-agent-"+idOld+".json"), true)
	noLeftovers(t, root)
}

// claudeCopy writes the session's bundle into another project folder, as
// Claude Code does when a session is resumed from another directory.
func claudeCopy(t *testing.T, root, project, id string, age int) {
	t.Helper()
	for _, p := range []string{id + ".jsonl", id + "/subagents/agent-a.jsonl"} {
		fileAt(t, root, "projects/"+project+"/"+p, age)
	}
}

func sizeOf(t *testing.T, root string, prefixes ...string) int64 {
	t.Helper()
	var n int64
	for _, prefix := range prefixes {
		_ = filepath.WalkDir(filepath.Join(root, prefix), func(path string, d fs.DirEntry, err error) error {
			if err == nil && !d.IsDir() {
				st, _ := d.Info()
				n += st.Size()
			}
			return nil
		})
	}
	return n
}

// The same session id in two project folders shares what Claude Code keeps
// per id (extras, prompt history). The copies are one session: kept while one
// of them is young, deleted together otherwise, with the shared files counted
// once.
func TestClaudeSessionInTwoProjectsSharesItsExtras(t *testing.T) {
	extras := []string{"file-history", "session-env", "tasks", "debug", "todos"}
	for name, youngCopy := range map[string]bool{"one copy stays": true, "both copies go": false} {
		t.Run(name, func(t *testing.T) {
			root := t.TempDir()
			claudeSession(t, root, idOld, 40)
			claudeExtras(t, root, idOld, 40)
			age := 40
			if youngCopy {
				age = 1
			}
			claudeCopy(t, root, "q", idOld, age)
			history := filepath.Join(root, "history.jsonl")
			if err := os.WriteFile(history, []byte(`{"display":"x","sessionId":"`+idOld+`"}`+"\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			p, q, extraBytes := sizeOf(t, root, "projects/p"), sizeOf(t, root, "projects/q"), sizeOf(t, root, extras...)
			before := homeTree(t, root)
			r, err := Run(context.Background(), claudeOpts(root, testServer(), func() liveSessions { return open() }))
			if err != nil || r.Outcome != "completed" || r.BytesBefore != p+q+extraBytes {
				t.Fatalf("%+v %v (want %d bytes before)", r, err, p+q+extraBytes)
			}
			after := homeTree(t, root)
			kept, _ := os.ReadFile(history)
			if youngCopy {
				if r.Deleted != 0 || !maps.Equal(before, after) {
					t.Fatalf("%+v: a session with a young copy changed", r)
				}
				if !strings.Contains(string(kept), idOld) {
					t.Fatal("the prompt history of the remaining copy was removed")
				}
			} else {
				if r.Deleted != 1 || r.FreedBytes != p+q+extraBytes {
					t.Fatalf("%+v, want %d bytes freed", r, p+q+extraBytes)
				}
				for path := range after {
					if strings.Contains(path, idOld) {
						t.Fatalf("left behind: %s", path)
					}
				}
				if strings.Contains(string(kept), idOld) {
					t.Fatal("the prompt history of a deleted session stayed")
				}
			}
			noLeftovers(t, root)
		})
	}
}

// A session written to in one of its folders while it is set aside moves back
// with all of its copies.
func TestClaudeSessionInTwoProjectsMovesBackTogether(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeExtras(t, root, idOld, 40)
	claudeCopy(t, root, "q", idOld, 40)
	o := claudeOpts(root, testServer(), func() liveSessions { return open() })
	o.setAside = func() { fileAt(t, root, "projects/p/"+idOld+".jsonl", 0) }
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	exists(t, filepath.Join(root, "projects/q", idOld+".jsonl"), true)
	exists(t, filepath.Join(root, "file-history", idOld), true)
}

// A session written anew in both of its folders while set aside keeps both
// originals in quarantine, and its one receipt names both: the copies are
// restored one after the other and must not overwrite each other's receipt.
func TestClaudeSessionInTwoProjectsKeepsOneReceiptForBothCopies(t *testing.T) {
	root := t.TempDir()
	claudeSession(t, root, idOld, 40)
	claudeCopy(t, root, "q", idOld, 40)
	o := claudeOpts(root, testServer(), func() liveSessions { return open() })
	o.setAside = func() {
		for _, project := range []string{"p", "q"} {
			fileAt(t, root, "projects/"+project+"/"+idOld+".jsonl", 0)
		}
	}
	r, err := Run(context.Background(), o)
	if err != nil || r.Outcome != "completed" || r.Deleted != 0 {
		t.Fatalf("%+v %v", r, err)
	}
	receipts, _ := filepath.Glob(filepath.Join(root, ".cxx-housekeeping/recovered/*.json"))
	if len(receipts) != 1 {
		t.Fatal(receipts)
	}
	raw, err := os.ReadFile(receipts[0])
	if err != nil {
		t.Fatal(err)
	}
	var receipt struct {
		Copies []string `json:"retained_copies"`
	}
	if err = json.Unmarshal(raw, &receipt); err != nil || len(receipt.Copies) != 2 {
		t.Fatalf("receipt %s %v", raw, err)
	}
	for _, kept := range receipt.Copies {
		exists(t, kept, true)
	}
}
