package housekeeping

import (
	"fmt"
	"os"
	"slices"
	"strings"
	"testing"
)

// forcePS runs nativeBusy's ps branch with canned output, as on BSD and macOS.
func forcePS(t *testing.T, out string) {
	t.Helper()
	oldGOOS, oldOutput := processGOOS, psOutput
	processGOOS = "freebsd"
	psOutput = func() ([]byte, error) { return []byte(out), nil }
	t.Cleanup(func() { processGOOS, psOutput = oldGOOS, oldOutput })
}

func TestPSArgsGiveEachKeywordItsOwnOption(t *testing.T) {
	// BSD ps reads "-o uid=,pid=,command=" as uid with the header
	// "pid=,command=", which hid every live native session off Linux.
	want := []string{"-o", "uid=", "-o", "pid=", "-o", "command="}
	if !slices.Equal(psArgs[len(psArgs)-len(want):], want) {
		t.Fatalf("psArgs=%q", psArgs)
	}
	for _, arg := range psArgs {
		if strings.Contains(arg, ",") {
			t.Fatalf("combined -o list %q in %q", arg, psArgs)
		}
	}
}

func TestNativeBusyReadsBSDPSOutput(t *testing.T) {
	uid, self := os.Getuid(), os.Getpid()
	other := uid + 1
	forcePS(t, fmt.Sprintf(""+
		"    0     1 /sbin/init --\n"+
		"%5d %5d /usr/local/bin/claude --resume abc\n"+
		"%5d   812 /usr/sbin/cron -s\n", uid, self+1, uid))
	if busy, err := nativeBusy("claude"); err != nil || !busy {
		t.Fatalf("own native claude: busy=%t err=%v", busy, err)
	}
	for name, out := range map[string]string{
		"other user":    fmt.Sprintf("%d 4242 /usr/local/bin/claude\n", other),
		"self":          fmt.Sprintf("%d %d /usr/local/bin/claude\n", uid, self),
		"no command":    fmt.Sprintf("%d 4242\n", uid),
		"version query": fmt.Sprintf("%d 4242 /usr/local/bin/claude --version\n", uid),
		"other tools":   fmt.Sprintf("%d 4242 /usr/local/bin/codex exec\n", uid),
	} {
		forcePS(t, out)
		if busy, err := nativeBusy("claude"); err != nil || busy {
			t.Fatalf("%s: busy=%t err=%v", name, busy, err)
		}
	}
}

func TestNativeBusyRefusesPSOutputThatIgnoredTheFormat(t *testing.T) {
	// What BSD ps prints for the old combined format: a header made of the
	// remaining keywords, then the uid column only.
	forcePS(t, "pid=,command=\n    0\n 1001\n")
	busy, err := nativeBusy("claude")
	if err == nil || busy || !strings.Contains(err.Error(), "unrecognised ps output") {
		t.Fatalf("busy=%t err=%v", busy, err)
	}
}
