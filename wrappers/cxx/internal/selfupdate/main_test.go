package selfupdate_test

import (
	"os"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestMain(m *testing.M) { os.Exit(testhome.Run(m)) }
