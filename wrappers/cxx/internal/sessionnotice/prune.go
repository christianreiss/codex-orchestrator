package sessionnotice

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

// ledgerLifetime is how long a session's ledger outlives its last delivery. A
// notice expires after a day, so a ledger this old cannot suppress a current one.
const ledgerLifetime = 7 * 24 * time.Hour

// kinds are the mailbox directories below ~/.cache/codex-orchestrator.
var kinds = []string{"auth-notices", "content-notices"}

// Prune removes the ledgers of sessions that have not received a notice for
// ledgerLifetime, in every mailbox of this user. A session that is receiving
// one right now keeps its ledger.
func Prune() error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	var failures []error
	for _, kind := range kinds {
		mailboxes, _ := filepath.Glob(filepath.Join(home, ".cache", "codex-orchestrator", kind, "*", ".lock"))
		for _, lock := range mailboxes {
			failures = append(failures, pruneMailbox(filepath.Dir(lock), time.Now().Add(-ledgerLifetime)))
		}
	}
	return errors.Join(failures...)
}

func pruneMailbox(dir string, before time.Time) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return err
	}
	newest := map[string]time.Time{}
	for _, entry := range entries {
		session, ok := ledgerSession(entry.Name())
		if !ok {
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if at, seen := newest[session]; !seen || info.ModTime().After(at) {
			newest[session] = info.ModTime()
		}
	}
	var failures []error
	for session, at := range newest {
		if at.Before(before) {
			failures = append(failures, removeLedger(dir, session, before))
		}
	}
	return errors.Join(failures...)
}

func ledgerSession(name string) (string, bool) {
	for _, suffix := range []string{".seen.json", ".seen", ".delivery"} {
		if session, ok := strings.CutSuffix(name, suffix); ok && validSession(session) {
			return session, true
		}
	}
	return "", false
}

// removeLedger takes the session's own delivery lock first, so a delivery that
// is being written is never pulled away.
func removeLedger(dir, session string, before time.Time) error {
	path := filepath.Join(dir, session)
	lock, err := os.OpenFile(path+".delivery", os.O_RDWR, 0)
	if err == nil {
		defer lock.Close()
		if posix.Flock(int(lock.Fd()), posix.LOCK_EX|posix.LOCK_NB) != nil {
			return nil
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if info, err := os.Stat(path + ".seen"); err == nil && !info.ModTime().Before(before) {
		return nil // delivered since the directory was read
	}
	var failures []error
	for _, suffix := range []string{".seen.json", ".seen", ".delivery"} {
		if err := os.Remove(path + suffix); err != nil && !errors.Is(err, os.ErrNotExist) {
			failures = append(failures, err)
		}
	}
	return errors.Join(failures...)
}
