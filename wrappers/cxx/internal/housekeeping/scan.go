package housekeeping

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

var uuidRE = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// kimiSessionRE matches a Kimi Code session id. Kimi Code names a session
// session_<UUID> (createSessionId in 2.10) and uses that id unchanged for its
// directory, the id in its state.json, session_index.jsonl and resume. A
// session migrated from kimi-cli or imported from another engine is named
// ses_<…>; housekeeping leaves those alone.
var kimiSessionRE = regexp.MustCompile(`^session_[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// sessionIDRE is the native session id of engine, as scan reports it.
func sessionIDRE(engine string) *regexp.Regexp {
	if engine == "kimi" {
		return kimiSessionRE
	}
	return uuidRE
}

// rolloutRE matches a Codex transcript. Codex compresses the transcript of an
// idle session to .jsonl.zst, keeps its modification time and still resumes it.
var rolloutRE = regexp.MustCompile(`^rollout-.*-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl(?:\.zst)?$`)

type artifact struct {
	Path     string
	Size     int64
	Modified time.Time
	Mode     fs.FileMode
}
type session struct {
	Parent    string
	ID        string
	IDs       []string
	Files     []artifact
	Bytes     int64
	Modified  time.Time
	Protected bool
	Reason    string
}

func safePath(root, path string) error {
	rel, err := filepath.Rel(root, path)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return errors.New("artifact outside native home")
	}
	cur := root
	if s, err := os.Lstat(root); err != nil || !s.IsDir() || s.Mode()&os.ModeSymlink != 0 {
		return errors.New("native home is not a real directory")
	}
	for _, p := range strings.Split(rel, string(os.PathSeparator)) {
		cur = filepath.Join(cur, p)
		s, err := os.Lstat(cur)
		if err != nil {
			return err
		}
		if s.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("symlink artifact: %s", rel)
		}
	}
	return nil
}
func addArtifact(root, path string, s *session) error {
	if err := safePath(root, path); err != nil {
		return err
	}
	st, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if !st.Mode().IsRegular() {
		return errors.New("nonregular session artifact")
	}
	s.Files = append(s.Files, artifact{path, st.Size(), st.ModTime(), st.Mode()})
	s.Bytes += st.Size()
	if st.ModTime().After(s.Modified) {
		s.Modified = st.ModTime()
	}
	return nil
}
func addTree(root, path string, s *session) error {
	return filepath.WalkDir(path, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.Type()&os.ModeSymlink != 0 {
			return errors.New("session artifact symlink")
		}
		if !d.IsDir() {
			return addArtifact(root, p, s)
		}
		return safePath(root, p)
	})
}

// claudeExtraParts are the places outside projects/ that Claude Code names
// after a session id: edit backups, the session environment, the task list
// and the debug log. Claude Code prunes them only after cleanupPeriodDays,
// which clx sets to ten years, so a removed session takes them along.
func claudeExtraParts(id string) []string {
	return []string{
		filepath.Join("file-history", id),
		filepath.Join("session-env", id),
		filepath.Join("tasks", id),
		filepath.Join("debug", id+".txt"),
	}
}

// claudeTodo reports whether a file in todos/ belongs to the session: older
// Claude Code versions keep one list per session and agent there.
func claudeTodo(name, id string) bool {
	return strings.HasPrefix(name, id+"-agent-") && strings.HasSuffix(name, ".json")
}

// claudeExtraDirUsable reports whether a top-level folder of per-session
// places may be touched. One that is a link or not a folder is left alone with
// everything in it; one that does not exist yet may still be created.
func claudeExtraDirUsable(root, dir string) bool {
	st, err := os.Lstat(filepath.Join(root, dir))
	if os.IsNotExist(err) {
		return true
	}
	return err == nil && st.IsDir() && st.Mode()&os.ModeSymlink == 0
}

// usableClaudeParts drops the parts below a per-session folder that is left
// alone (claudeExtraDirUsable).
func usableClaudeParts(root string, parts []string) []string {
	var out []string
	for _, part := range parts {
		top, _, _ := strings.Cut(part, string(filepath.Separator))
		if top != "projects" && !claudeExtraDirUsable(root, top) {
			continue
		}
		out = append(out, part)
	}
	return out
}

// keepUnsafe keeps a Claude session one of whose files is a link, not a
// regular file or unreadable (unsafe_native_artifact) instead of stopping the
// scan of every session. One that vanished meanwhile stays an error, so the
// scan is repeated.
func keepUnsafe(s *session, err error) error {
	if err == nil || errors.Is(err, fs.ErrNotExist) {
		return err
	}
	s.Protected, s.Reason = true, "unsafe_native_artifact"
	return nil
}

// addClaudeExtras adds what Claude Code keeps outside the project folder for
// the session, under keepUnsafe.
func addClaudeExtras(root, id string, todos []os.DirEntry, s *session) error {
	unsafe := func(err error) error { return keepUnsafe(s, err) }
	for _, part := range usableClaudeParts(root, claudeExtraParts(id)) {
		path := filepath.Join(root, part)
		st, err := os.Lstat(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return unsafe(err)
		}
		if st.IsDir() {
			err = addTree(root, path, s)
		} else {
			err = addArtifact(root, path, s)
		}
		if err != nil {
			return unsafe(err)
		}
	}
	for _, f := range todos {
		if claudeTodo(f.Name(), id) {
			if err := addArtifact(root, filepath.Join(root, "todos", f.Name()), s); err != nil {
				return unsafe(err)
			}
		}
	}
	return nil
}

func scan(root, engine string) ([]session, error) {
	var result []session
	switch engine {
	case "codex":
		// An interrupted compression or archiving leaves two files of one session.
		seen := map[string]int{}
		for _, folder := range []string{"sessions", "archived_sessions"} {
			base := filepath.Join(root, folder)
			if _, err := os.Lstat(base); os.IsNotExist(err) {
				continue
			}
			err := filepath.WalkDir(base, func(path string, d fs.DirEntry, err error) error {
				if err != nil {
					return err
				}
				if d.Type()&os.ModeSymlink != 0 {
					return errors.New("symlink in session tree")
				}
				if d.IsDir() {
					return safePath(root, path)
				}
				m := rolloutRE.FindStringSubmatch(d.Name())
				if len(m) == 0 {
					return nil
				}
				if i, ok := seen[m[1]]; ok {
					return addArtifact(root, path, &result[i])
				}
				s := session{ID: m[1], IDs: []string{m[1]}}
				if err := addArtifact(root, path, &s); err != nil {
					return err
				}
				snapshot := filepath.Join(root, "shell_snapshots", s.ID+".sh")
				if _, err := os.Lstat(snapshot); err == nil {
					if err = addArtifact(root, snapshot, &s); err != nil {
						return err
					}
				} else if !os.IsNotExist(err) {
					return err
				}
				seen[s.ID] = len(result)
				result = append(result, s)
				return nil
			})
			if err != nil {
				return nil, err
			}
		}
	case "claude":
		projects, err := os.ReadDir(filepath.Join(root, "projects"))
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		byID := map[string]int{}
		var todos []os.DirEntry
		if claudeExtraDirUsable(root, "todos") {
			todos, err = os.ReadDir(filepath.Join(root, "todos"))
			if err != nil && !os.IsNotExist(err) {
				return nil, err
			}
		}
		for _, p := range projects {
			if !p.IsDir() {
				continue
			}
			base := filepath.Join(root, "projects", p.Name())
			if err = safePath(root, base); err != nil {
				return nil, err
			}
			files, err := os.ReadDir(base)
			if err != nil {
				return nil, err
			}
			for _, f := range files {
				id := strings.TrimSuffix(f.Name(), ".jsonl")
				if f.IsDir() || !strings.HasSuffix(f.Name(), ".jsonl") || !uuidRE.MatchString(id) {
					continue
				}
				// One id in several project folders (a session resumed from
				// another directory) is one session: its copies share what
				// Claude Code keeps per id, so they are kept or deleted
				// together and the shared files count once.
				i, copied := byID[id]
				if !copied {
					i = len(result)
					byID[id] = i
					result = append(result, session{ID: id, IDs: []string{id}})
				}
				s := &result[i]
				if err = keepUnsafe(s, addArtifact(root, filepath.Join(base, f.Name()), s)); err != nil {
					return nil, err
				}
				artifacts := filepath.Join(base, id)
				if _, err = os.Lstat(artifacts); err == nil {
					if err = keepUnsafe(s, addTree(root, artifacts, s)); err != nil {
						return nil, err
					}
				} else if !os.IsNotExist(err) {
					return nil, err
				}
				if copied {
					continue
				}
				if err = addClaudeExtras(root, id, todos, s); err != nil {
					return nil, err
				}
			}
		}
	case "grok":
		projects, err := os.ReadDir(filepath.Join(root, "sessions"))
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		for _, p := range projects {
			if !p.IsDir() {
				continue
			}
			base := filepath.Join(root, "sessions", p.Name())
			if err = safePath(root, base); err != nil {
				return nil, err
			}
			dirs, err := os.ReadDir(base)
			if err != nil {
				return nil, err
			}
			for _, d := range dirs {
				if !d.IsDir() || !uuidRE.MatchString(d.Name()) {
					continue
				}
				s := session{ID: d.Name(), IDs: []string{d.Name()}}
				if err = addTree(root, filepath.Join(base, d.Name()), &s); err != nil {
					return nil, err
				}
				raw, err := os.ReadFile(filepath.Join(base, d.Name(), "summary.json"))
				if os.IsNotExist(err) {
					s.Protected = true
					s.Reason = "incomplete_native_metadata"
				} else if err != nil {
					return nil, err
				} else {
					var meta struct {
						Info struct {
							ID string `json:"id"`
						} `json:"info"`
						Parent string `json:"parent_session_id"`
						Pinned bool   `json:"pinned"`
					}
					if err = json.Unmarshal(raw, &meta); err != nil || meta.Info.ID != s.ID {
						return nil, errors.New("unsupported Grok session summary")
					}
					if meta.Parent != "" && !uuidRE.MatchString(meta.Parent) {
						return nil, errors.New("invalid Grok parent session")
					}
					s.Parent = meta.Parent
					if meta.Pinned {
						s.Protected = true
						s.Reason = "native_pin"
					}
				}
				result = append(result, s)
			}
		}
	case "kimi":
		projects, err := os.ReadDir(filepath.Join(root, "sessions"))
		if os.IsNotExist(err) {
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		for _, p := range projects {
			if !p.IsDir() || strings.HasPrefix(p.Name(), ".") {
				continue
			}
			base := filepath.Join(root, "sessions", p.Name())
			if err = safePath(root, base); err != nil {
				return nil, err
			}
			dirs, err := os.ReadDir(base)
			if err != nil {
				return nil, err
			}
			for _, d := range dirs {
				if !d.IsDir() || !kimiSessionRE.MatchString(d.Name()) {
					continue
				}
				path := filepath.Join(base, d.Name())
				item := session{ID: d.Name(), IDs: []string{d.Name()}}
				if err = addTree(root, path, &item); err != nil {
					return nil, err
				}
				raw, err := os.ReadFile(filepath.Join(path, "state.json"))
				if os.IsNotExist(err) {
					raw, err = os.ReadFile(filepath.Join(path, "session-meta", "state.json"))
				}
				if os.IsNotExist(err) {
					item.Protected = true
					item.Reason = "incomplete_native_metadata"
				} else if err != nil {
					return nil, err
				} else {
					var meta struct {
						ID      string `json:"id"`
						Version int    `json:"version"`
						Custom  struct {
							Parent string `json:"parent_session_id"`
							Pinned bool   `json:"pinned"`
						} `json:"custom"`
					}
					if json.Unmarshal(raw, &meta) != nil || meta.ID != item.ID || meta.Version != 2 {
						return nil, errors.New("unsupported Kimi session state")
					}
					if meta.Custom.Parent != "" && !kimiSessionRE.MatchString(meta.Custom.Parent) {
						return nil, errors.New("invalid Kimi parent session")
					}
					item.Parent = meta.Custom.Parent
					if meta.Custom.Pinned {
						item.Protected = true
						item.Reason = "native_pin"
					}
				}
				result = append(result, item)
			}
		}
	default:
		return nil, errors.New("unsupported engine")
	}
	seen := map[string]bool{}
	for _, s := range result {
		if seen[s.ID] {
			return nil, errors.New("ambiguous duplicate native session id")
		}
		seen[s.ID] = true
	}
	return result, nil
}
func selectSessions(sessions []session, p Policy, now time.Time) ([]session, int64, int) {
	sort.Slice(sessions, func(i, j int) bool {
		if sessions[i].Modified.Equal(sessions[j].Modified) {
			return sessions[i].ID < sessions[j].ID
		}
		return sessions[i].Modified.Before(sessions[j].Modified)
	})
	var total int64
	protected := 0
	for _, s := range sessions {
		total += s.Bytes
		if s.Protected {
			protected++
		}
	}
	remaining := total
	var chosen []session
	for _, s := range sessions {
		if s.Protected {
			continue
		}
		age := now.Sub(s.Modified)
		if age >= time.Duration(p.RetentionDays)*24*time.Hour || remaining > p.MaxBytes && age >= time.Duration(p.MinAgeDays)*24*time.Hour {
			chosen = append(chosen, s)
			remaining -= s.Bytes
		}
	}
	return chosen, total, protected
}

// Read metadata-sized JSONL records without loading multi-gigabyte history.
func rewriteJSONL(root, path string, ids map[string]bool, key string) error {
	return rewriteJSONLChecked(root, path, ids, key, func() error { return nil })
}

// rewriteJSONLChecked replaces the file only if check, asked last, agrees.
func rewriteJSONLChecked(root, path string, ids map[string]bool, key string, check func() error) error {
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return nil
	}
	if err := safePath(root, path); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	tmp, err := os.CreateTemp(filepath.Dir(path), ".housekeeping-index-*")
	if err != nil {
		return err
	}
	name := tmp.Name()
	defer os.Remove(name)
	defer tmp.Close()
	scan := bufio.NewScanner(f)
	scan.Buffer(make([]byte, 65536), 64<<20)
	for scan.Scan() {
		var row map[string]json.RawMessage
		if err = json.Unmarshal(scan.Bytes(), &row); err != nil {
			return err
		}
		var id string
		_ = json.Unmarshal(row[key], &id)
		if !ids[id] {
			if _, err = tmp.Write(append(append([]byte{}, scan.Bytes()...), '\n')); err != nil {
				return err
			}
		}
	}
	if err = scan.Err(); err != nil {
		return err
	}
	if err = tmp.Sync(); err != nil {
		return err
	}
	if err = tmp.Close(); err != nil {
		return err
	}
	if err = check(); err != nil {
		return err
	}
	return os.Rename(name, path)
}

// Validate native index formats before quarantining anything. A malformed or
// incomplete tail is not permission to silently discard unrelated history.
func preflightIndexes(root, engine string) error {
	var jsonl []string
	var objects []string
	switch engine {
	case "codex":
		jsonl = []string{filepath.Join(root, "session_index.jsonl"), filepath.Join(root, "history.jsonl")}
		objects = []string{filepath.Join(root, ".codex-global-state.json"), filepath.Join(root, ".codex-global-state.json.bak")}
	case "claude":
		jsonl = []string{filepath.Join(root, "history.jsonl")}
		objects, _ = filepath.Glob(filepath.Join(root, "projects", "*", "sessions-index.json"))
	case "grok":
		jsonl, _ = filepath.Glob(filepath.Join(root, "sessions", "*", "prompt_history.jsonl"))
	case "kimi":
		jsonl = []string{filepath.Join(root, "session_index.jsonl")}
	}
	for _, path := range append(append([]string{}, jsonl...), objects...) {
		if _, err := os.Lstat(path); os.IsNotExist(err) {
			continue
		}
		if err := safePath(root, path); err != nil {
			return err
		}
	}
	for _, path := range jsonl {
		f, err := os.Open(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		s := bufio.NewScanner(f)
		s.Buffer(make([]byte, 65536), 64<<20)
		for s.Scan() {
			var row map[string]json.RawMessage
			if err = json.Unmarshal(s.Bytes(), &row); err != nil {
				f.Close()
				return fmt.Errorf("unsupported native history record: %s", filepath.Base(path))
			}
		}
		err = s.Err()
		f.Close()
		if err != nil {
			return err
		}
	}
	for _, path := range objects {
		raw, err := os.ReadFile(path)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return err
		}
		var row map[string]json.RawMessage
		if err = json.Unmarshal(raw, &row); err != nil {
			return fmt.Errorf("unsupported native index: %s", filepath.Base(path))
		}
		if engine == "claude" {
			var entries []map[string]json.RawMessage
			if row["entries"] == nil {
				return errors.New("unknown Claude session index")
			}
			if err = json.Unmarshal(row["entries"], &entries); err != nil {
				return err
			}
		}
	}
	return nil
}
