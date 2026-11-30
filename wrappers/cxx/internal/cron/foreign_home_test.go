package cron

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/homeowner"
)

// A schedule line from an older cxx can still run the coordinator as root with
// another user's HOME. It must not write maintenance state, refreshed configs
// or engine content there, but it must still reconcile the schedule, because
// that is what rewrites such a line to run as the home's owner.
func TestCoordinatorAsRootWithForeignHomeOnlyReconcilesTheSchedule(t *testing.T) {
	stubCoordinator(t)
	home := os.Getenv("HOME") // stubCoordinator points HOME at an empty temp dir
	oldCheck, oldSeed := checkHome, loadRunSeed
	t.Cleanup(func() { checkHome, loadRunSeed = oldCheck, oldSeed })
	foreign := &homeowner.ForeignHomeError{Home: home, UID: 1000}
	checkHome = func() error { return foreign }
	loadRunSeed = func() (*config.Config, error) {
		return &config.Config{Engine: config.EngineClaude, Wrapper: config.Wrapper{AutoUpdate: true}}, nil
	}
	var calls []string
	refreshRunConfigs = func(context.Context, *config.Config, string, io.Writer) ([]*config.Config, []string, string, error) {
		calls = append(calls, "refresh")
		return nil, nil, "", errors.New("must not refresh")
	}
	reconcileRunSchedule = func(_ context.Context, _ string, nightly bool) error {
		calls = append(calls, "schedule")
		if !nightly {
			t.Error("seed's auto-update setting was not passed to the schedule")
		}
		return nil
	}
	ensureAgentService = func(context.Context, string, io.Writer, io.Writer) error {
		calls = append(calls, "service")
		return nil
	}
	runEngineTick = func(context.Context, string, []string, []string, io.Writer, io.Writer) error {
		calls = append(calls, "tick")
		return nil
	}

	var stdout, stderr bytes.Buffer
	err := Run(context.Background(), nil, true, &stdout, &stderr)
	if !errors.Is(err, foreign) {
		t.Fatalf("Run() = %v, want the foreign-home refusal", err)
	}
	if len(calls) != 1 || calls[0] != "schedule" {
		t.Fatalf("coordinator calls = %v, want only the schedule reconcile", calls)
	}
	entries, readErr := os.ReadDir(home)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if len(entries) != 0 {
		t.Fatalf("coordinator wrote into the foreign HOME: %v", entries)
	}
}
