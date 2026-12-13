package update

import (
	"context"
	"errors"
	"log/slog"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Transaction is one self-update of the wrapper. Every route runs the same
// steps in the same order:
//
//	Resolve    the verified configuration that names the release
//	Protect    the engine's local credentials, before anything changes
//	Stage      download and digest check, or a prefetched copy
//	SelfCheck  the staged binary proves it can serve this host
//	Swap       atomic replacement of the installed binary
//	Protect    again, for credentials written while it was replaced
//	Reexec     continue in the new binary
//
// Stage, SelfCheck and Swap are Install. What differs per route is passed in:
// how the release is resolved, how the engine protects its credentials, and
// how the route continues. Resolve, Protect and Reexec cannot live here:
// resolving fetches the signed config (fleetconfig imports this package), and
// both protection and re-exec belong to the engine packages, which import it
// too.
type Transaction struct {
	// Resolve returns the verified configuration that names the release
	// (selfupdate.Resolve). Required.
	Resolve func(context.Context) (*config.Config, error)
	// Protect secures the engine's local credentials. Nil when the engine
	// has none to lose (Grok and Kimi hold access-only projections).
	Protect func(context.Context) error
	// Protected says the route already ran Protect before it resolved the
	// release, as `cdx update` and `clx update` do ahead of their up-to-date
	// check. Run then protects only after the swap.
	Protected bool
	// Install stages, self-checks and swaps the release Resolve returned.
	// Nil means Install.
	Install func(context.Context, *config.Config) (string, error)
	// Reexec continues in the installed binary; it does not return on
	// success. Nil when the route does not re-exec.
	Reexec func(exe string) error
	// Logger receives Install's progress. Nil discards it.
	Logger *slog.Logger
}

// ReexecError is a failed continuation. The new binary is installed.
type ReexecError struct {
	Exe string
	Err error
}

func (e *ReexecError) Error() string { return e.Err.Error() }
func (e *ReexecError) Unwrap() error { return e.Err }

// Resolved is the Resolve step of a route that already holds the verified
// configuration naming the release.
func Resolved(cfg *config.Config) func(context.Context) (*config.Config, error) {
	return func(context.Context) (*config.Config, error) { return cfg, nil }
}

// Run performs every step. It returns the installed path as soon as the swap
// happened, also when a later step fails (a failing Install's path is passed
// through as it returned it). Errors of Resolve, Protect and Install are
// returned unchanged; a failed Reexec is a *ReexecError.
func (t Transaction) Run(ctx context.Context) (string, error) {
	signed, err := t.resolve(ctx)
	if err != nil {
		return "", err
	}
	if !t.Protected {
		if err := t.protect(ctx); err != nil {
			return "", err
		}
	}
	exe, err := t.install(ctx, signed)
	if err != nil {
		return exe, err
	}
	if err := t.protect(ctx); err != nil {
		return exe, err
	}
	if t.Reexec == nil {
		return exe, nil
	}
	if err := t.Reexec(exe); err != nil {
		return exe, &ReexecError{Exe: exe, Err: err}
	}
	return exe, nil
}

// Prefetch performs Resolve, Stage and SelfCheck into the staging directory
// without Swap, so a later Run swaps locally. Credentials are not touched.
func (t Transaction) Prefetch(ctx context.Context) (string, error) {
	signed, err := t.resolve(ctx)
	if err != nil {
		return "", err
	}
	return Prefetch(ctx, signed)
}

func (t Transaction) resolve(ctx context.Context) (*config.Config, error) {
	if t.Resolve == nil {
		return nil, errors.New("cxx update: no release resolver")
	}
	signed, err := t.Resolve(ctx)
	if err == nil && signed == nil {
		err = errors.New("cxx update: no release resolved")
	}
	return signed, err
}

func (t Transaction) protect(ctx context.Context) error {
	if t.Protect == nil {
		return nil
	}
	return t.Protect(ctx)
}

func (t Transaction) install(ctx context.Context, signed *config.Config) (string, error) {
	if t.Install != nil {
		return t.Install(ctx, signed)
	}
	logger := t.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	return Install(ctx, signed, logger)
}
