package claude

import (
	"reflect"
	"testing"
)

var advisorEnvNames = []string{
	"CLAUDE_CODE_DISABLE_ADVISOR_TOOL",
	"CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR",
	"CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL",
}

func TestAdvisorSwitchesAreStrippedAndPinnedInOverlay(t *testing.T) {
	writeRuntimeCredentials(t, oauthCredentialsFixture)
	for _, name := range advisorEnvNames {
		t.Setenv(name, "1")
	}
	env := buildEnv(testRuntimeConfig(), nil)
	for _, name := range advisorEnvNames {
		if values := envValues(env, name); len(values) != 0 {
			t.Errorf("%s survived the child environment: %q", name, values)
		}
	}
	overlay := overlayEnv(t, nil)
	want := map[string]string{
		"CLAUDE_CODE_DISABLE_ADVISOR_TOOL":             "1",
		"CLAUDE_CODE_ENABLE_DEPRECATED_ADVISOR":        "",
		"CLAUDE_CODE_ENABLE_EXPERIMENTAL_ADVISOR_TOOL": "",
	}
	for name, v := range want {
		if got, ok := overlay[name]; !ok || got != v {
			t.Errorf("overlay %s=%q (present=%v), want %q", name, got, ok, v)
		}
	}
}

func TestStripAdvisorFlag(t *testing.T) {
	for _, tc := range []struct {
		name    string
		in      []string
		want    []string
		dropped bool
	}{
		{"absent", []string{"-p", "hi"}, []string{"-p", "hi"}, false},
		{"separate value", []string{"--advisor", "opus", "-p", "hi"}, []string{"-p", "hi"}, true},
		{"equals value", []string{"-p", "--advisor=opus", "hi"}, []string{"-p", "hi"}, true},
		{"middle", []string{"--model", "sonnet", "--advisor", "opus", "-p", "hi"}, []string{"--model", "sonnet", "-p", "hi"}, true},
		{"twice", []string{"--advisor", "a", "-p", "--advisor=b", "hi"}, []string{"-p", "hi"}, true},
		{"value of another option", []string{"--append-system-prompt", "--advisor", "-p", "hi"}, []string{"--append-system-prompt", "--advisor", "-p", "hi"}, false},
		{"after separator is a prompt", []string{"-p", "--", "--advisor", "x"}, []string{"-p", "--", "--advisor", "x"}, false},
		{"before separator", []string{"--advisor", "opus", "--", "--advisor", "x"}, []string{"--", "--advisor", "x"}, true},
		{"trailing flag without value", []string{"-p", "hi", "--advisor"}, []string{"-p", "hi"}, true},
		{"flag before separator keeps the separator", []string{"--advisor", "--", "hi"}, []string{"--", "hi"}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			in := append([]string(nil), tc.in...)
			got, dropped := stripAdvisorFlag(in)
			if dropped != tc.dropped || !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("stripAdvisorFlag(%q) = %q, %v; want %q, %v", tc.in, got, dropped, tc.want, tc.dropped)
			}
			if !reflect.DeepEqual(in, tc.in) {
				t.Fatalf("input mutated: %q, was %q", in, tc.in)
			}
		})
	}
}
