package main

import (
	"bytes"
	"os"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
)

// A root run with another user's HOME must stop before any persona, sync,
// update or native start writes into that home; the incident left root-owned
// configs there that broke the user for six weeks.
func TestRootWithForeignHomeIsRefusedBeforeWriting(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	for _, env := range []string{"CDX_CONFIG_PATH", "CLX_CONFIG_PATH", "CGX_CONFIG_PATH", "CKX_CONFIG_PATH"} {
		t.Setenv(env, "")
	}
	old := checkForeignHome
	t.Cleanup(func() { checkForeignHome = old })
	checkForeignHome = func() error { return &homeowner.ForeignHomeError{Home: home, UID: 1000} }

	tests := []struct {
		invokedAs string
		args      []string
	}{
		{"clx", nil},
		{"clx", []string{"sync"}},
		{"cdx", []string{"run"}},
		{"cgx", []string{"update"}},
		{"ckx", []string{"housekeeping"}},
		{"cxx", []string{"claude", "run"}},
		{"cxx", []string{"native", "claude", "--", "--version"}},
		{"cxx", []string{"sync"}},
		{"cxx", []string{"update"}},
	}
	for _, tt := range tests {
		t.Run(tt.invokedAs+" "+strings.Join(tt.args, " "), func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			if got := run(tt.invokedAs, tt.args, &stdout, &stderr); got != 1 {
				t.Fatalf("exit = %d, want 1; stderr=%q", got, stderr.String())
			}
			if !strings.Contains(stderr.String(), "belongs to uid 1000") {
				t.Fatalf("refusal does not name the owner: %q", stderr.String())
			}
			entries, err := os.ReadDir(home)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 0 {
				t.Fatalf("refused run wrote into HOME: %v", entries)
			}
		})
	}
}

func TestForeignHomeGuardLeavesHelpAndVersionAlone(t *testing.T) {
	old := checkForeignHome
	t.Cleanup(func() { checkForeignHome = old })
	checkForeignHome = func() error { return &homeowner.ForeignHomeError{Home: "/home/u", UID: 1000} }
	var stdout, stderr bytes.Buffer
	if got := run("clx", []string{"--wrapper-version"}, &stdout, &stderr); got != 0 {
		t.Fatalf("version refused: exit %d, stderr=%q", got, stderr.String())
	}
	for _, args := range [][]string{{"--help"}, {"run", "-h"}, {"help"}, {"--version"}, {"-W"}} {
		if !writesNothing(args) {
			t.Fatalf("%v treated as writing", args)
		}
	}
	for _, args := range [][]string{nil, {"sync"}, {"run"}, {"claude", "--", "--help"}, {"--version", "extra"}} {
		if writesNothing(args) {
			t.Fatalf("%v treated as read-only", args)
		}
	}
}
