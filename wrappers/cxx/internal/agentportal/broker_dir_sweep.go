package agentportal

import (
	"os"
	"path/filepath"
	"strings"
	"time"
)

const brokerDirPrefix = "cxx-agent-portal-"

// brokerDirMinAge keeps a directory that a broker is still starting up in:
// newBrokerDir creates it before its socket listens.
const brokerDirMinAge = 5 * time.Minute

// sweepStaleBrokerDirs removes the broker directories a killed session left
// behind. The broker removes its own directory on a clean close; a SIGKILL or a
// crash cannot. A directory goes only when it
//   - is a real directory (never a symlink) named like a broker directory,
//   - belongs to the current user,
//   - is older than minAge, and
//   - has no broker socket that answers (portal.sock, the receiver owner socket).
//
// Failures are ignored: housekeeping never blocks a launch.
func sweepStaleBrokerDirs(roots []string, minAge time.Duration) {
	seen := map[string]bool{}
	for _, root := range roots {
		root = filepath.Clean(root)
		if seen[root] {
			continue
		}
		seen[root] = true
		entries, err := os.ReadDir(root)
		if err != nil {
			continue
		}
		for _, entry := range entries {
			if !strings.HasPrefix(entry.Name(), brokerDirPrefix) {
				continue
			}
			dir := filepath.Join(root, entry.Name())
			info, err := os.Lstat(dir)
			if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
				continue
			}
			if !ownedByCurrentUser(info) || time.Since(info.ModTime()) < minAge {
				continue
			}
			if !brokerGone(filepath.Join(dir, "portal.sock")) || !brokerGone(filepath.Join(dir, ReceiverOwnerSocketName)) {
				continue
			}
			_ = os.RemoveAll(dir)
		}
	}
}

// sweepOwnBrokerDirs is the start-up sweep: both places newBrokerDir uses.
func sweepOwnBrokerDirs() {
	sweepStaleBrokerDirs([]string{os.TempDir(), "/tmp"}, brokerDirMinAge)
}
