package claude

import (
	"strings"
	"testing"
)

func TestCloudSessionFlagsAreRefused(t *testing.T) {
	for _, tc := range []struct {
		args []string
		want string
	}{
		{[]string{"--cloud"}, "--cloud"},
		{[]string{"--cloud", "x"}, "--cloud"},
		{[]string{"--cloud=x"}, "--cloud"},
		{[]string{"--remote"}, "--remote"},
		{[]string{"--remote=x"}, "--remote"},
		{[]string{"-p", "hi", "--cloud", "x"}, "--cloud"},
		{[]string{"hi", "--cloud", "x"}, "--cloud"},
		{[]string{"--environment", "ccpool_x"}, "--environment"},
		{[]string{"--environment=ccpool_x"}, "--environment"},
		{[]string{"--model", "opus", "--verbose", "--cloud", "x"}, "--cloud"},
		{[]string{"--add-dir", "a", "b", "--remote", "x"}, "--remote"},
		{[]string{"--cloud", "--help"}, ""},
		// Allowed forms.
		{[]string{"--append-system-prompt", "--cloud"}, ""},
		{[]string{"--append-system-prompt", "--remote"}, ""},
		{[]string{"--", "--cloud"}, ""},
		{[]string{"--", "--environment", "x"}, ""},
		{[]string{"plugin", "tag", "--remote", "origin"}, ""},
		{[]string{"--model", "opus", "plugin", "tag", "--remote", "origin"}, ""},
		{[]string{"--teleport"}, ""},
		{[]string{"--teleport", "abc"}, ""},
		{[]string{"--remote-control"}, ""},
		{[]string{"--remote-control", "name"}, ""},
		{[]string{"--rc"}, ""},
		{[]string{"-p", "hi"}, ""},
		{nil, ""},
	} {
		if got := UnsupportedNativeService(tc.args); got != tc.want {
			t.Errorf("%q: got %q want %q", tc.args, got, tc.want)
		}
	}
}

func TestCloudSessionFlagRefusalMessage(t *testing.T) {
	_, _, _, err := prepareRuntimeAuthSettingsFile([]string{"--cloud", "x"}, "claude")
	if err == nil || !strings.Contains(err.Error(), "--cloud") || !strings.Contains(err.Error(), "Anthropic infrastructure") {
		t.Fatalf("unexpected error: %v", err)
	}
}
