package accessonly_test

import (
	"fmt"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/accessonly"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/grok"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/kimi"
)

// Each moved slice runs once per access-only engine with that engine's own
// core, so a slice that drifts for one engine fails here by name.
var engines = []struct {
	name, wrapper string
	core          accessonly.Engine
	resume        []string
}{
	{"grok", "cgx", grok.AccessCore(), []string{"--resume"}},
	{"kimi", "ckx", kimi.AccessCore(), []string{"-S"}},
}

func TestEnginesParse(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			home := t.TempDir()
			t.Setenv("HOME", home)
			t.Setenv("XDG_CONFIG_HOME", "")
			defaultPath := filepath.Join(home, ".config", "codex-orchestrator", e.wrapper+".json")
			for _, tc := range []struct {
				argv []string
				want accessonly.Options
				err  string
			}{
				{nil, accessonly.Options{ConfigPath: defaultPath, Command: "run"}, ""},
				{[]string{"resume", "abc", "--quota-choice-reset"}, accessonly.Options{ConfigPath: defaultPath, Command: "run", QuotaChoiceReset: true, Args: append(append([]string{}, e.resume...), "abc")}, ""},
				{[]string{"-4", "--config", "/c", "status", "--minimal", "x"}, accessonly.Options{ConfigPath: "/c", Command: "status", IPv4: true, Minimal: true, SkipBoot: true, Args: []string{"x"}}, ""},
				{[]string{"--execute"}, accessonly.Options{ConfigPath: defaultPath, Command: "run"}, "--execute requires a prompt"},
				{[]string{"--uninstall", "--yes"}, accessonly.Options{ConfigPath: defaultPath, Command: "uninstall", Args: []string{"--yes"}}, ""},
			} {
				got, err := accessonly.Parse(e.core, tc.argv)
				if (err == nil) != (tc.err == "") || (err != nil && err.Error() != tc.err) {
					t.Fatalf("%q: err %v, want %q", tc.argv, err, tc.err)
				}
				if !reflect.DeepEqual(got, tc.want) {
					t.Fatalf("%q:\n got %+v\nwant %+v", tc.argv, got, tc.want)
				}
			}
		})
	}
}

func TestEnginesRefusal(t *testing.T) {
	for _, e := range engines {
		t.Run(e.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			install := e.core.InstallRefusal()
			for _, tc := range []struct {
				argv []string
				want string
			}{
				{[]string{"update"}, install},
				{[]string{"upgrade", "--force"}, install},
				{[]string{"update", "--help"}, ""},
				{[]string{"--version", "update"}, ""},
				{[]string{"--oauth"}, fmt.Sprintf(e.core.AuthRefusal(), "--oauth")},
				{[]string{"--", "update"}, ""},
				{[]string{"fix", "it"}, ""},
			} {
				if got := accessonly.Refusal(e.core, tc.argv); got != tc.want {
					t.Fatalf("%q: refusal %q, want %q", tc.argv, got, tc.want)
				}
			}
			if _, err := accessonly.NativeOptions(e.core, []string{"update"}); err == nil || err.Error() != install {
				t.Fatalf("native update: %v", err)
			}
			o, err := accessonly.NativeOptions(e.core, []string{"login"})
			if err != nil || o.Command != "login" || !o.NativeInvocation || !o.SkipBoot {
				t.Fatalf("native login: %+v %v", o, err)
			}
			if !accessonly.HelpPassthrough(e.name, []string{"mcp", "--help"}) || accessonly.HelpPassthrough(e.name, []string{"--", "--help"}) {
				t.Fatal("help passthrough")
			}
		})
	}
}
