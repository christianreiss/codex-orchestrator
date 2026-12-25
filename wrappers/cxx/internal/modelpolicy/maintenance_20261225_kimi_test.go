package modelpolicy_test

import (
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/modelpolicy"
)

// Kimi Code 2.11.0 reads an option after -p as that option when the prompt
// comes from --stdin or --file, so the policy must see the model native will
// use. 2.10.0 runs `-p --stdin -m x` with model x, too.
func TestKimiPromptSourceCannotHideModel(t *testing.T) {
	home := t.TempDir()
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte("default_model='k3'\n"), 0600); err != nil {
		t.Fatal(err)
	}
	apply := func(args []string) ([]string, error) {
		return modelpolicy.Apply(fixture("kimi", "k3", "k3.1-pro"), args, home, nil, nil)
	}
	for _, args := range [][]string{
		{"-p", "-m", "banned", "--stdin"},
		{"--prompt", "-m", "banned", "--file", "task.md"},
		{"-p", "-mbanned", "--file=task.md"},
		{"-yp", "--model=banned", "--stdin"},
		{"-p", "--stdin", "-m", "banned"},
		{"-p", "-S", "session_1", "--model", "banned", "--stdin"},
		{"--file", "task.md", "-p", "-m", "banned"},
	} {
		if got, err := apply(args); err == nil {
			t.Fatalf("%q: model missed, args=%q", args, got)
		}
	}
	got, err := apply([]string{"-p", "-m", "k3", "--stdin"})
	if want := []string{"--model", "k3.1-pro"}; err != nil || !slices.Equal(got[:2], want) || !slices.Equal(got[len(got)-2:], []string{"-p", "--stdin"}) {
		t.Fatalf("args=%q err=%v", got, err)
	}
	// Without a source the token is 2.10.0's prompt text (2.11.0 refuses the
	// argv), so it is neither a model nor rewritten.
	for _, args := range [][]string{{"-p", "--model=banned"}, {"--prompt", "-mbanned"}} {
		got, err := apply(args)
		if err != nil || !slices.Equal(got[len(got)-2:], args) {
			t.Fatalf("%q: args=%q err=%v", args, got, err)
		}
	}
}
