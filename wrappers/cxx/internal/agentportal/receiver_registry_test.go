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
	listen := func(name string) (*net.UnixListener, string) {
		socket := filepath.Join(home, name)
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
	for session, socket := range map[string]string{"live": liveSocket, "dead": deadSocket, "removed": filepath.Join(home, "gone.sock")} {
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
