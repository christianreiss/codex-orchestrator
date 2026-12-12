package uninstall

import (
	"os"
	"testing"
)

// An uninstall works on the home directory and the host's managed Claude
// settings. No test may reach the real ones.
func TestMain(m *testing.M) {
	home, err := os.MkdirTemp("", "uninstall-home-")
	if err != nil {
		panic(err)
	}
	for _, name := range []string{"HOME", "XDG_RUNTIME_DIR", "CLX_CHANNEL_POLICY_DIR"} {
		if err := os.Setenv(name, home); err != nil {
			panic(err)
		}
	}
	for _, name := range []string{"CODEX_HOME", "XDG_CONFIG_HOME"} {
		_ = os.Unsetenv(name)
	}
	code := m.Run()
	_ = os.RemoveAll(home)
	os.Exit(code)
}
