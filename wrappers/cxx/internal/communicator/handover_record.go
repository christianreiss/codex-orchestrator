package communicator

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// handoverRecord remembers that an owner of one namespace (runtimeID) handed
// over to one installed binary while native sessions ran. The successor
// starts from that install; if it still reads as replaced against the same
// install, the handover did not take effect (a client restarted an old
// image, an install that keeps the path but not the file), and a second
// handover would only cut the sessions' streams again. That owner therefore
// keeps the fully quiet gate. A different install, or another namespace,
// starts fresh.
type handoverRecord struct {
	RuntimeID      string    `json:"runtime_id"`
	InstalledPath  string    `json:"installed_path"`
	InstalledSize  int64     `json:"installed_size"`
	InstalledMtime int64     `json:"installed_mtime_ns"`
	RunningVersion string    `json:"running_version,omitempty"`
	Mode           string    `json:"mode"`
	At             time.Time `json:"at"`
}

// handoverRecordRetention bounds how long records of other namespaces stay.
const handoverRecordRetention = 30 * 24 * time.Hour

// handoverRecordDir is where the records live: ~/.cxx/owner-handover, beside
// api-update.json, not in the runtime directory, whose sweep reaps only
// directories holding locks, sockets and logs. Go test binaries get no
// default directory and therefore never hand over under live sessions
// unless a test sets one.
var handoverRecordDir = func() string {
	if exe, err := os.Executable(); err != nil || strings.HasSuffix(exe, ".test") {
		return ""
	}
	home, err := os.UserHomeDir()
	if err != nil || home == "" {
		return ""
	}
	return filepath.Join(home, ".cxx", "owner-handover")
}

// installedIdentity names the file now installed at the owner's start path.
// `cxx update` installs fresh bytes by rename, so every install has its own
// size and modification time.
func (i *executableImage) installedIdentity() (handoverRecord, bool) {
	if i == nil {
		return handoverRecord{}, false
	}
	info, err := os.Stat(i.path)
	if err != nil {
		return handoverRecord{}, false
	}
	return handoverRecord{InstalledPath: i.path, InstalledSize: info.Size(), InstalledMtime: info.ModTime().UnixNano()}, true
}

func (r handoverRecord) sameInstall(o handoverRecord) bool {
	return r.RuntimeID == o.RuntimeID && r.InstalledPath == o.InstalledPath && r.InstalledSize == o.InstalledSize && r.InstalledMtime == o.InstalledMtime
}

func handoverRecordPath(dir, runtimeID string) string {
	return filepath.Join(dir, "owner-"+runtimeID+".json")
}

// liveHandoverAllowed reports whether this replaced owner may hand over while
// native sessions run or its own work does not quiet down. It fails closed:
// no namespace, no record directory, an unreadable install or a record of an
// earlier handover to this same install all keep the fully quiet gate, and
// the reason is reported in status as handover_suppressed.
func (s *server) liveHandoverAllowed() bool {
	s.mu.Lock()
	suppressed := s.handoverSuppressed
	s.mu.Unlock()
	if suppressed != "" {
		return false
	}
	reason := ""
	dir := handoverRecordDir()
	current, ok := s.image.installedIdentity()
	switch {
	case s.runtimeID == "" || dir == "":
		reason = "record_unavailable"
	case !ok:
		reason = "installed_binary_unreadable"
	default:
		current.RuntimeID = s.runtimeID
		if raw, err := os.ReadFile(handoverRecordPath(dir, s.runtimeID)); err == nil {
			var previous handoverRecord
			if json.Unmarshal(raw, &previous) == nil && previous.sameInstall(current) {
				reason = "already_handed_over"
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			reason = "record_unavailable"
		}
	}
	if reason == "" {
		return true
	}
	s.mu.Lock()
	s.handoverSuppressed = reason
	s.mu.Unlock()
	return false
}

// recordHandover persists the handover before the owner stops, so the
// successor sees it from its first check.
func (s *server) recordHandover(mode string) error {
	dir := handoverRecordDir()
	current, ok := s.image.installedIdentity()
	if dir == "" || s.runtimeID == "" || !ok {
		return errors.New("handover record unavailable")
	}
	current.RuntimeID, current.RunningVersion, current.Mode, current.At = s.runtimeID, s.version, mode, time.Now().UTC()
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	raw, err := json.Marshal(current)
	if err != nil {
		return err
	}
	path := handoverRecordPath(dir, s.runtimeID)
	tmp, err := os.CreateTemp(dir, ".owner-*.tmp")
	if err != nil {
		return err
	}
	_, err = tmp.Write(raw)
	if err == nil {
		err = tmp.Sync()
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err == nil {
		err = os.Chmod(tmp.Name(), 0o600)
	}
	if err == nil {
		err = os.Rename(tmp.Name(), path)
	}
	if err != nil {
		os.Remove(tmp.Name())
		return err
	}
	pruneHandoverRecords(dir, path, current.At)
	return nil
}

// pruneHandoverRecords removes records of other namespaces (servers, deep
// scopes) that have not handed over for handoverRecordRetention.
func pruneHandoverRecords(dir, keep string, now time.Time) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		path := filepath.Join(dir, name)
		if path == keep || !strings.HasPrefix(name, "owner-") || !strings.HasSuffix(name, ".json") {
			continue
		}
		if info, err := entry.Info(); err == nil && now.Sub(info.ModTime()) > handoverRecordRetention {
			os.Remove(path)
		}
	}
}
