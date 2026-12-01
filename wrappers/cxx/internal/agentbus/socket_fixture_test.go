package agentbus

import (
	"os"
	"testing"
)

// Unix socket addresses must fit in sockaddr_un even when TMPDIR or the test name is long.
func socketFixtureDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "cxx-bus-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.RemoveAll(dir); err != nil {
			t.Error(err)
		}
	})
	return dir
}
