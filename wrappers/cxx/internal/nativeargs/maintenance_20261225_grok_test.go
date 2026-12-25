package nativeargs

import (
	"strings"
	"testing"
)

const grokForkSource = "01234567-89ab-4cde-8fab-0123456789ab"

// Grok Build 1.0.113+ root `--fork [<SESSION_ID_OR_TITLE>]` takes an optional
// value like `--resume`: the next word that is no flag is the source session,
// whatever it spells, and the word after it can be a command. Dispatch cases
// checked against 1.0.116 with a trailing --help.
func TestGrokForkDispatch(t *testing.T) {
	for _, tc := range []struct {
		args    []string
		command string
		at      int
		service string
	}{
		{[]string{"--fork", "x", "login"}, "login", 2, ""},
		{[]string{"--fork", "x", "logout"}, "logout", 2, ""},
		{[]string{"--fork", "x", "update"}, "update", 2, ""},
		{[]string{"--fork", "x", "worker", "start"}, "worker", 2, "worker"},
		{[]string{"--fork", "x", "leader", "worker"}, "leader", 2, "leader worker"},
		{[]string{"--fork=x", "login"}, "login", 1, ""},
		{[]string{"--fork=", "login"}, "login", 1, ""},
		{[]string{"--fork=worker", "worker", "start"}, "worker", 1, "worker"},
		{[]string{"--fork", "-", "login"}, "login", 2, ""},
		{[]string{"--fork", "--debug", "login"}, "login", 2, ""},
		{[]string{"--fork", "update", "update"}, "update", 2, ""},
		{[]string{"--fork", "login"}, "", -1, ""},
		{[]string{"--fork", "logout"}, "", -1, ""},
		{[]string{"--fork", "worker"}, "", -1, ""},
		{[]string{"--fork", "update"}, "", -1, ""},
		{[]string{"--fork=login"}, "", -1, ""},
		{[]string{"--fork", "--", "login"}, "", -1, ""},
		{[]string{"--fork"}, "", -1, ""},
	} {
		command, at := Command("grok", tc.args)
		if command != tc.command || at != tc.at {
			t.Errorf("%q: command %q at %d, want %q at %d", tc.args, command, at, tc.command, tc.at)
		}
		if got := UnsupportedService("grok", tc.args); got != tc.service {
			t.Errorf("%q: refused as %q, want %q", tc.args, got, tc.service)
		}
	}
	for _, args := range [][]string{{"--fork", "x", "login"}, {"--fork=x", "logout"}, {"--fork", "login", "login"}, {"--fork", "--debug", "login"}} {
		if err := ValidateAuth("grok", args); err != nil {
			t.Errorf("auth grammar %q: %v", args, err)
		}
	}
	// A fork is a new session, not a resumed one.
	if Resumed("grok", []string{"--fork", grokForkSource}) {
		t.Error("--fork reads as a resumed session")
	}
}

// Grok 1.0.112 and older reject --fork itself before reading any command, so
// the newer grammar cannot change a launch they accept: it applies on every
// host, without a version probe.
func TestGrokForkNeedsNoVersionDecision(t *testing.T) {
	for _, args := range []string{"--fork x login", "--fork x worker start", "--fork login", "--fork=x update", "--fork", "hello --fork x login"} {
		if _, err, differs := GrokLegacyArgs(strings.Fields(args)); differs || err != nil {
			t.Errorf("%q asks for the installed version: %v", args, err)
		}
	}
}
