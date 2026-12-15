package transfers

import (
	"bytes"
	"testing"
)

func TestHelpWorksAtEverySubcommandLevel(t *testing.T) {
	for _, args := range [][]string{{"--help"}, {"-h"}, {"put", "--help"}, {"get", "-h"}} {
		var out, errOut bytes.Buffer
		if code := Command(args, "codex", &out, &errOut); code != 0 || out.String() != usage+"\n" || errOut.Len() != 0 {
			t.Fatalf("%v: code=%d out=%q err=%q", args, code, out.String(), errOut.String())
		}
	}
	var out, errOut bytes.Buffer
	if code := Command([]string{"put", "f", "--bogus"}, "codex", &out, &errOut); code != 2 {
		t.Fatalf("unknown flag must still fail: %d", code)
	}
}
