package layout

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

// A released lock leaves no file behind, and holders stay exclusive while
// released locks remove their file under concurrent waiters.
func TestLayoutLockLeavesNoFileAndStaysExclusive(t *testing.T) {
	t.Setenv("TMPDIR", t.TempDir())
	target := filepath.Join(t.TempDir(), "cxx")
	var holders, overlaps atomic.Int32
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 25 {
				if err := WithTargetLock(context.Background(), target, func() error {
					if holders.Add(1) != 1 {
						overlaps.Add(1)
					}
					holders.Add(-1)
					return nil
				}); err != nil {
					t.Error(err)
					return
				}
			}
		})
	}
	wg.Wait()
	if overlaps.Load() != 0 {
		t.Fatalf("%d overlapping holders", overlaps.Load())
	}
	entries, err := os.ReadDir(os.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), lockPrefix) {
			t.Fatalf("released lock left %s behind", entry.Name())
		}
	}
}
