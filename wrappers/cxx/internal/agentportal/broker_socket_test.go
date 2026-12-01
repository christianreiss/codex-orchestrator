package agentportal

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func TestBrokerUsesThePreferredTempRootWhenBothSocketsFit(t *testing.T) {
	testhome.Isolate(t)
	base := testhome.SocketDir(t)
	for _, tc := range []struct {
		name       string
		root       string
		wantParent string
	}{
		{"short", filepath.Join(base, "launch"), filepath.Join(base, "launch")},
		{"long", filepath.Join(base, strings.Repeat("x", 125)), "/tmp"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.Mkdir(tc.root, 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("TMPDIR", tc.root)
			s := &Session{ID: "test-session", BridgeToken: testBridgeToken, Engine: "codex"}
			broker, err := s.StartBroker(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = broker.Close() })
			if parent := filepath.Dir(broker.dir); parent != tc.wantParent {
				t.Fatalf("broker directory parent = %q, want %q", parent, tc.wantParent)
			}
			info, err := os.Stat(broker.dir)
			if err != nil || info.Mode().Perm() != 0700 {
				t.Fatalf("broker directory permissions: %v, %v", info, err)
			}
			owner, err := net.Listen("unix", filepath.Join(broker.dir, "receiver-owner.sock"))
			if err != nil {
				t.Fatal(err)
			}
			_ = owner.Close()
			if err := broker.Close(); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(broker.dir); !os.IsNotExist(err) {
				t.Fatalf("broker directory still present after close: %v", err)
			}
			entries, err := os.ReadDir(tc.root)
			if err != nil || len(entries) != 0 {
				t.Fatalf("temporary root after close: %v, %v", entries, err)
			}
		})
	}
}
