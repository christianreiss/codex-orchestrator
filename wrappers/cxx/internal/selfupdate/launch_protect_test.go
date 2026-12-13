package selfupdate_test

import (
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
)

// A launch that repairs the wrapper first uploads an unsent Codex or Claude
// login, like every other update route. While the server refuses it, the
// binary stays as it is and the launch goes on with it.
func TestLaunchRepairKeepsAnUnsentLogin(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("runs the wrapper with POSIX shell fixtures")
	}
	hostname, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	key := configtest.NewKey(t)
	built := filepath.Join(t.TempDir(), "cxx")
	build := exec.Command("go", "build", "-o", built, "-ldflags", "-X main.Version="+runningVersion+" "+key.LinkerFlag(t), "./cmd/cxx")
	build.Dir = "../.."
	build.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build: %v: %s", err, out)
	}
	original, err := os.ReadFile(built)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ alias, engine string }{{"cdx", "codex"}, {"clx", "claude"}} {
		t.Run(tc.alias, func(t *testing.T) {
			got := runRoute(t, key, original, hostname, tc.engine, []string{tc.alias, "--execute", "hello"},
				signedVersion, signedVersion, false, false, true, nil)
			if !strings.Contains(got, "binary unchanged\n") || !strings.Contains(got, "command=store") || strings.Contains(got, "GET /signed/cxx") {
				t.Fatalf("the launch replaced the binary before the login was stored:\n%s", got)
			}
		})
	}
}
