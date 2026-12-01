package agentbus

import (
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// Unix socket addresses must fit in sockaddr_un even when TMPDIR or the test name is long.
func socketFixtureDir(t *testing.T) string {
	t.Helper()
	return testhome.SocketDir(t)
}
