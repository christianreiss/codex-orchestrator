package update

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// The steps run in one order, a failure stops every later step, and the
// caller can tell an installed binary from an untouched one.
func TestTransactionOrderAndFailures(t *testing.T) {
	signed := &config.Config{Engine: config.EngineCodex}
	boom := errors.New("boom")
	for _, tc := range []struct {
		name, failAt string
		calls, exe   string
		reexecErr    bool
	}{
		{name: "success", calls: "resolve protect install protect reexec", exe: "/new/cxx"},
		{name: "resolve", failAt: "resolve", calls: "resolve"},
		{name: "protect before", failAt: "protect1", calls: "resolve protect"},
		{name: "install", failAt: "install", calls: "resolve protect install"},
		{name: "protect after", failAt: "protect2", calls: "resolve protect install protect", exe: "/new/cxx"},
		{name: "reexec", failAt: "reexec", calls: "resolve protect install protect reexec", exe: "/new/cxx", reexecErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls []string
			protects := 0
			step := func(name string) error {
				calls = append(calls, strings.TrimRight(name, "12"))
				if name == tc.failAt {
					return boom
				}
				return nil
			}
			exe, err := Transaction{
				Resolve: func(context.Context) (*config.Config, error) { return signed, step("resolve") },
				Protect: func(context.Context) error {
					protects++
					return step("protect" + string(rune('0'+protects)))
				},
				Install: func(_ context.Context, cfg *config.Config) (string, error) {
					if cfg != signed {
						t.Fatal("install did not receive the resolved config")
					}
					if err := step("install"); err != nil {
						return "", err
					}
					return "/new/cxx", nil
				},
				Reexec: func(exe string) error {
					if exe != "/new/cxx" {
						t.Fatalf("reexec %q", exe)
					}
					return step("reexec")
				},
			}.Run(context.Background())
			if got := strings.Join(calls, " "); got != tc.calls {
				t.Fatalf("calls %q, want %q", got, tc.calls)
			}
			if exe != tc.exe {
				t.Fatalf("exe %q, want %q", exe, tc.exe)
			}
			if (tc.failAt == "") != (err == nil) || (err != nil && !errors.Is(err, boom)) {
				t.Fatalf("err %v", err)
			}
			var reexec *ReexecError
			if errors.As(err, &reexec) != tc.reexecErr || (tc.reexecErr && (reexec.Exe != "/new/cxx" || err.Error() != "boom")) {
				t.Fatalf("reexec error %v", err)
			}
		})
	}
}

// A route that protected the credentials before resolving the release is
// protected again only after the swap.
func TestTransactionProtectedBeforeResolve(t *testing.T) {
	var calls []string
	exe, err := Transaction{
		Resolve:   Resolved(&config.Config{Engine: config.EngineClaude}),
		Protected: true,
		Protect:   func(context.Context) error { calls = append(calls, "protect"); return nil },
		Install: func(context.Context, *config.Config) (string, error) {
			calls = append(calls, "install")
			return "/new/cxx", nil
		},
		Reexec: func(string) error { calls = append(calls, "reexec"); return nil },
	}.Run(context.Background())
	if got := strings.Join(calls, " "); exe != "/new/cxx" || err != nil || got != "install protect reexec" {
		t.Fatalf("%q %v calls %q", exe, err, got)
	}
}

// Optional steps may be left out; Resolve may not.
func TestTransactionOptionalSteps(t *testing.T) {
	signed := &config.Config{Engine: config.EngineGrok}
	exe, err := Transaction{
		Resolve: Resolved(signed),
		Install: func(context.Context, *config.Config) (string, error) { return "/new/cxx", nil },
	}.Run(context.Background())
	if exe != "/new/cxx" || err != nil {
		t.Fatalf("%q %v", exe, err)
	}
	called := false
	for _, resolve := range []func(context.Context) (*config.Config, error){nil, Resolved(nil)} {
		_, err := Transaction{Resolve: resolve, Install: func(context.Context, *config.Config) (string, error) {
			called = true
			return "", nil
		}}.Run(context.Background())
		if err == nil || called {
			t.Fatalf("ran without a resolved release: %v", err)
		}
	}
}

// The default Install and Prefetch refuse a configuration that was not
// verified, before any download.
func TestTransactionDefaultsRequireASignedRelease(t *testing.T) {
	testhome.Isolate(t)
	cfg := configtest.Config(config.EngineCodex, "https://fixture.test")
	tx := Transaction{Resolve: Resolved(&cfg)}
	if _, err := tx.Run(context.Background()); err == nil || !strings.Contains(err.Error(), "signed configuration") {
		t.Fatalf("run: %v", err)
	}
	if _, err := tx.Prefetch(context.Background()); err == nil || !strings.Contains(err.Error(), "signed configuration") {
		t.Fatalf("prefetch: %v", err)
	}
}
