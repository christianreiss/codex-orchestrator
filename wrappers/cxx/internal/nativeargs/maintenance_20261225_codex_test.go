package nativeargs

import (
	"slices"
	"testing"
)

// Codex 0.180 added --effort, --verbosity, --reasoning-summary and
// --service-tier (exec, exec fork|review, review; exec resume lacks the last),
// --web-search and --approvals-reviewer (exec, exec resume|fork) and app-server
// --forced-login-method/--log-dir. Each takes exactly one value.
func TestCodex0180ConversationFlagsKeepCommandShapedValues(t *testing.T) {
	flags := map[string][][]string{
		"--effort":              {{"exec"}, {"e"}, {"exec", "resume"}, {"exec", "fork"}, {"exec", "review"}, {"review"}},
		"--verbosity":           {{"exec"}, {"exec", "resume"}, {"exec", "fork"}, {"exec", "review"}, {"review"}},
		"--reasoning-summary":   {{"exec"}, {"exec", "resume"}, {"exec", "fork"}, {"exec", "review"}, {"review"}},
		"--service-tier":        {{"exec"}, {"exec", "fork"}, {"exec", "review"}, {"review"}},
		"--web-search":          {{"exec"}, {"exec", "resume"}, {"exec", "fork"}},
		"--approvals-reviewer":  {{"exec"}, {"exec", "resume"}, {"exec", "fork"}},
		"--forced-login-method": {{"app-server"}},
		"--log-dir":             {{"app-server"}},
	}
	for flag, scopes := range flags {
		for _, scope := range scopes {
			at := len(scope)
			for _, value := range []string{"high", "resume", "login", "--remote", "--cloud"} {
				separate := append(slices.Clone(scope), flag, value, "prompt")
				if name, got, end := Option("codex", separate, at); name != flag || got != value || end != at+1 {
					t.Fatalf("%q: name=%q value=%q end=%d", separate, name, got, end)
				}
				if Has("codex", separate, "--remote", "--cloud") {
					t.Fatalf("%q: value became an option", separate)
				}
				equal := append(slices.Clone(scope), flag+"="+value, "prompt")
				if name, got, end := Option("codex", equal, at); name != flag || got != value || end != at {
					t.Fatalf("%q: name=%q value=%q end=%d", equal, name, got, end)
				}
			}
		}
	}
}

func TestCodex0180ConversationFlagValuesAreNoSessionCommand(t *testing.T) {
	for _, flag := range []string{"--effort", "--verbosity", "--reasoning-summary", "--service-tier", "--web-search", "--approvals-reviewer"} {
		for _, args := range [][]string{{"exec", flag, "resume", "p"}, {"exec", flag + "=resume", "p"}} {
			if command, _ := CodexSessionCommand(args); command != "exec" || Resumed("codex", args) {
				t.Fatalf("%q read as %q", args, command)
			}
		}
		args := []string{"exec", flag, "review", "resume", "--last"}
		if command, at := CodexSessionCommand(args); command != "resume" || at != 3 {
			t.Fatalf("%q: nested command %q at %d", args, command, at)
		}
	}
}
