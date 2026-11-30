package agentbus

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
)

// `cxx agent service install` run as root with another user's HOME wrote a
// root-owned ~/.cxx/agent/service-deployment there (the cnt incident). Every
// mutating action must refuse before the sweep, the policy query or a write.
func TestServiceActionsRefuseRootWithAForeignHome(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_CONFIG_HOME", "")
	foreign := &homeowner.ForeignHomeError{Home: home, UID: 1000}
	oldCheck, oldPolicy, oldSweep := checkServiceHome, workerPolicy, foreignSweepEnabled
	t.Cleanup(func() { checkServiceHome, workerPolicy, foreignSweepEnabled = oldCheck, oldPolicy, oldSweep })
	checkServiceHome = func() error { return foreign }
	workerPolicy = func() workerDecision {
		t.Error("policy queried despite the foreign HOME")
		return workerAllowed
	}
	foreignSweepEnabled = func() bool {
		t.Error("foreign-worker sweep ran despite the foreign HOME")
		return false
	}
	for _, action := range []string{"install", "start", "restart", "stop", "remove"} {
		var stdout, stderr bytes.Buffer
		if err := runServiceCommand([]string{action}, &stdout, &stderr); !errors.Is(err, foreign) {
			t.Fatalf("%s: err = %v, want the foreign-home refusal", action, err)
		}
	}
	var stdout, stderr bytes.Buffer
	if code := RunCommand([]string{"service", "install"}, strings.NewReader(""), &stdout, &stderr, "test"); code == 0 {
		t.Fatal("cxx agent service install succeeded with a foreign HOME")
	}
	if !strings.Contains(stderr.String(), "belongs to uid 1000") {
		t.Fatalf("refusal does not name the owner: %q", stderr.String())
	}
	if entries, err := os.ReadDir(home); err != nil || len(entries) != 0 {
		t.Fatalf("service action wrote into the foreign HOME: %v %v", entries, err)
	}
}

// Status writes nothing and stays available; the guard is not consulted.
func TestServiceGuardLeavesUnknownActionsAndArgumentErrorsAlone(t *testing.T) {
	old := checkServiceHome
	t.Cleanup(func() { checkServiceHome = old })
	checkServiceHome = func() error { return &homeowner.ForeignHomeError{Home: "/home/u", UID: 1000} }
	var stdout, stderr bytes.Buffer
	if err := runServiceCommand([]string{"bogus"}, &stdout, &stderr); err == nil || !strings.Contains(err.Error(), "unknown service action") {
		t.Fatalf("unknown action: %v", err)
	}
	if err := runServiceCommand(nil, &stdout, &stderr); err == nil || strings.Contains(err.Error(), "belongs to uid") {
		t.Fatalf("missing action: %v", err)
	}
}
