package housekeeping

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

var errHistoryBusy = errors.New("Claude's prompt history is in use; its entries are removed by the next run")

// cleanClaudeIndexes removes the prompt history and index entries of deleted
// sessions. Both may be written by running sessions.
func cleanClaudeIndexes(ctx context.Context, root string, ids map[string]bool) error {
	if err := cleanClaudeHistory(ctx, root, ids); err != nil {
		return err
	}
	paths, err := filepath.Glob(filepath.Join(root, "projects", "*", "sessions-index.json"))
	if err != nil {
		return err
	}
	for _, p := range paths {
		if err = safePath(root, p); err != nil {
			return err
		}
		raw, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		var v map[string]json.RawMessage
		if err = json.Unmarshal(raw, &v); err != nil {
			return err
		}
		var entries []map[string]json.RawMessage
		if err = json.Unmarshal(v["entries"], &entries); err != nil {
			return err
		}
		kept := entries[:0]
		for _, e := range entries {
			var id string
			_ = json.Unmarshal(e["sessionId"], &id)
			if !ids[id] {
				kept = append(kept, e)
			}
		}
		v["entries"], _ = json.Marshal(kept)
		raw, _ = json.Marshal(v)
		if err = atomicJSONBytes(p, raw); err != nil {
			return err
		}
	}
	return nil
}

// historyLockStale is when Claude considers history.jsonl.lock abandoned. The
// rewrite must be done well before.
const historyLockStale = 10 * time.Second

// historyLockTries times 100 ms is how long to wait for that lock.
var historyLockTries = 50

// cleanClaudeHistory rewrites history.jsonl under the lock every Claude process
// takes to append to it: the directory history.jsonl.lock.
func cleanClaudeHistory(ctx context.Context, root string, ids map[string]bool) error {
	path := filepath.Join(root, "history.jsonl")
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return nil
	}
	lock := path + ".lock"
	for attempt := 0; ; attempt++ {
		err := os.Mkdir(lock, 0700)
		if err == nil {
			break
		}
		if !os.IsExist(err) {
			return err
		}
		if st, err := os.Lstat(lock); err == nil && time.Since(st.ModTime()) > 6*historyLockStale {
			_ = os.Remove(lock) // left by a process that died; the next attempt takes it
		}
		if attempt >= historyLockTries {
			return errHistoryBusy
		}
		if err = pause(ctx, 100*time.Millisecond); err != nil {
			return err
		}
	}
	defer os.Remove(lock)
	locked := time.Now()
	before, err := os.Lstat(path)
	if err != nil {
		return err
	}
	return rewriteJSONLChecked(root, path, ids, "sessionId", func() error {
		now, err := os.Lstat(path)
		if err != nil {
			return err
		}
		if time.Since(locked) > historyLockStale/2 || !os.SameFile(before, now) || before.Size() != now.Size() || !before.ModTime().Equal(now.ModTime()) {
			return errHistoryBusy
		}
		return nil
	})
}
