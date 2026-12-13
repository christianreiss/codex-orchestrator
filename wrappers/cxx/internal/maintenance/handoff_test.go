package maintenance

import (
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
)

// A Grok or Kimi launch after a wrapper self-update, or a `cxx update`
// continuation, carries a one-shot marker. Background maintenance queued from
// there must not inherit it, or its own wrapper update refuses as a loop.
func TestChildEnvironmentDropsEveryHandOffMarker(t *testing.T) {
	inherited := []string{"PATH=/usr/bin"}
	for _, marker := range engine.HandOffMarkers() {
		inherited = append(inherited, marker+"=1")
	}
	for _, name := range engine.Names() {
		env, err := childEnv(name, "configs/"+name+".json", inherited)
		if err != nil {
			t.Fatal(err)
		}
		for _, item := range env {
			key, _, _ := strings.Cut(item, "=")
			if engine.IsHandOffMarker(key) {
				t.Errorf("%s: background maintenance inherits %s", name, item)
			}
		}
	}
}
