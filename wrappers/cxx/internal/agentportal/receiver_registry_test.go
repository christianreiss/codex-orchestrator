package agentportal

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestLocalReceiversDropsSessionsThatWereKilled(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CACHE_HOME", filepath.Join(home, ".cache"))
	// Unix socket paths are limited to about 100 bytes; t.TempDir() grows with
	// the test name and TMPDIR, so the sockets get their own short directory.
	sockets, err := os.MkdirTemp("/tmp", "rr")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockets) })
	listen := func(name string) (*net.UnixListener, string) {
		socket := filepath.Join(sockets, name)
		listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: socket, Net: "unix"})
		if err != nil {
			t.Fatal(err)
		}
		return listener, socket
	}
	live, liveSocket := listen("live.sock")
	defer live.Close()
	dead, deadSocket := listen("dead.sock")
	dead.SetUnlinkOnClose(false) // what a killed broker leaves behind
	dead.Close()
	entries := map[string]string{}
	for session, socket := range map[string]string{"live": liveSocket, "dead": deadSocket, "removed": filepath.Join(sockets, "gone.sock")} {
		path, err := LocalReceiver{SessionID: session, Socket: socket, Engine: "codex"}.register()
		if err != nil {
			t.Fatal(err)
		}
		entries[session] = path
	}
	got, err := LocalReceivers()
	if err != nil || len(got) != 1 || got[0].SessionID != "live" || got[0].Engine != "codex" {
		t.Fatalf("receivers = %+v, %v", got, err)
	}
	for session, path := range entries {
		if _, err := os.Stat(path); (err == nil) != (session == "live") {
			t.Errorf("entry of %s: %v", session, err)
		}
	}
}
