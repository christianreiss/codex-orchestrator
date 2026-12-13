package housekeeping

import (
	"context"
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
