package accessonly

import (
	"io"
	"os"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// The helper child of TestRestartEnvMarksTheContinuation prints the marker it
// sees; it answers before the test run creates its temporary directory.
func TestMain(m *testing.M) {
	if marker := os.Getenv("ACCESSONLY_PRINT_MARKER"); marker != "" {
		os.Stdout.WriteString(os.Getenv(marker))
		os.Exit(0)
	}
	os.Exit(testhome.Run(m))
}

// The restarted wrapper is a Go program, and Go keeps the first of
// duplicate environment keys. A marker inherited with another value must
// therefore be replaced, or the new binary does not see its loop guard.
func TestRestartEnvMarksTheContinuation(t *testing.T) {
	for _, marker := range []string{"CGX_WRAPPER_RESTARTED", "CKX_WRAPPER_RESTARTED"} {
		for _, inherited := range []string{"", "0", "1", "yes"} {
			environ := []string{"PATH=" + os.Getenv("PATH"), "ACCESSONLY_PRINT_MARKER=" + marker}
			if inherited != "" {
				environ = append(environ, marker+"="+inherited)
			}
			env := restartEnv(environ, marker)
			count := 0
			for _, kv := range env {
				if strings.HasPrefix(kv, marker+"=") {
					count++
				}
			}
			// os.StartProcess hands the environment over as is, like
			// syscall.Exec; os/exec would remove duplicates first.
			r, w, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			proc, err := os.StartProcess(os.Args[0], []string{os.Args[0], "-test.run=^TestRestartEnvMarksTheContinuation$"},
				&os.ProcAttr{Env: env, Files: []*os.File{nil, w, os.Stderr}})
			w.Close()
			if err != nil {
				t.Fatal(err)
			}
			out, _ := io.ReadAll(r)
			r.Close()
			if _, err := proc.Wait(); err != nil {
				t.Fatal(err)
			}
			if string(out) != "1" || count != 1 {
				t.Errorf("%s inherited as %q: the new binary sees %q (%d entries)", marker, inherited, out, count)
			}
		}
	}
}
