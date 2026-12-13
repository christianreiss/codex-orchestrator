//go:build !windows

package agentportal

import (
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func brokerDirAged(t *testing.T, root, name string, age time.Duration) string {
	t.Helper()
	dir := filepath.Join(root, name)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := time.Now().Add(-age)
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
	return dir
}

func ageBrokerDir(t *testing.T, dir string, age time.Duration) {
	t.Helper()
	old := time.Now().Add(-age)
	if err := os.Chtimes(dir, old, old); err != nil {
		t.Fatal(err)
	}
}

// A killed session cannot remove its broker directory (N-21). The next broker
// start removes the directories whose broker is gone, and only those.
func TestSweepStaleBrokerDirs(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "sw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })

	dead := brokerDirAged(t, root, "cxx-agent-portal-dead", time.Hour)
	// A socket file nobody listens on: what a killed broker leaves behind.
	stale, err := net.Listen("unix", filepath.Join(dead, "portal.sock"))
	if err != nil {
		t.Fatal(err)
	}
	stale.(*net.UnixListener).SetUnlinkOnClose(false)
	_ = stale.Close()
	ageBrokerDir(t, dead, time.Hour) // creating the socket touched it
	deadEmpty := brokerDirAged(t, root, "cxx-agent-portal-empty", time.Hour)

	live := brokerDirAged(t, root, "cxx-agent-portal-live", time.Hour)
	listener, err := net.Listen("unix", filepath.Join(live, "portal.sock"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			_ = c.Close()
		}
	}()
	ageBrokerDir(t, live, time.Hour)
	// The broker's other socket alone also keeps the directory.
	owner := brokerDirAged(t, root, "cxx-agent-portal-owner", time.Hour)
	ownerListener, err := net.Listen("unix", filepath.Join(owner, ReceiverOwnerSocketName))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ownerListener.Close() })
	ageBrokerDir(t, owner, time.Hour)

	young := brokerDirAged(t, root, "cxx-agent-portal-young", 0) // a broker still starting
	other := brokerDirAged(t, root, "unrelated-dir", time.Hour)

	sweepStaleBrokerDirs([]string{root}, 5*time.Minute)

	for _, gone := range []string{dead, deadEmpty} {
		if _, err := os.Stat(gone); !os.IsNotExist(err) {
			t.Errorf("%s was not removed (err=%v)", gone, err)
		}
	}
	for _, kept := range []string{live, owner, young, other} {
		if _, err := os.Stat(kept); err != nil {
			t.Errorf("%s must stay: %v", kept, err)
		}
	}
}

func TestSweepStaleBrokerDirsLeavesOtherUsersAndLinks(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "sw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	target := brokerDirAged(t, root, "target", time.Hour)
	link := filepath.Join(root, "cxx-agent-portal-link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	sweepStaleBrokerDirs([]string{root}, 5*time.Minute)
	if _, err := os.Lstat(link); err != nil {
		t.Errorf("a symlink named like a broker directory must stay: %v", err)
	}
	if _, err := os.Stat(target); err != nil {
		t.Errorf("the link target must stay: %v", err)
	}
	// Ownership: /proc entries and system directories are never ours.
	if ownedByCurrentUser(mustStat(t, "/")) && os.Getuid() != 0 {
		t.Errorf("/ must not count as owned by uid %d", os.Getuid())
	}
	if !ownedByCurrentUser(mustStat(t, target)) {
		t.Errorf("a directory this process created must count as owned")
	}
}

func mustStat(t *testing.T, path string) os.FileInfo {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatal(err)
	}
	return info
}
