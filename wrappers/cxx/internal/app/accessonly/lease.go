package accessonly

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/quotaadvice"
)

// LeaseRuntime is the part of an engine's private runtime the launch lease
// writes into: the leased access-only projection, then its auth broker.
type LeaseRuntime interface {
	Apply(raw json.RawMessage, generation int64) error
	Initialize(ctx context.Context, leases ...*accountpool.LeaseResponse) error
	StartAuthBroker(ctx context.Context) error
}

// StartLease leases this launch's account from pool, applies its projection
// to rt, runs the quota advice for the leased account, initializes the
// private credentials and starts the auth broker.
//
// release is never nil; the caller defers it at once (a no-op when no lease
// was taken). A nil lease means the launch ends with code and err, which may
// both be zero when the quota advice stopped it.
func StartLease(ctx context.Context, label string, cfg *config.Config, client *orchestrator.Client, pool *accountpool.Context, rt LeaseRuntime, args []string, headless bool) (release func(), lease *accountpool.LeaseResponse, code int, err error) {
	release, lease, err = pool.Start(ctx, client, false, func(raw json.RawMessage, _ string, _ bool) (bool, error) {
		err := rt.Apply(raw, 0)
		return err == nil, err
	})
	if err != nil {
		agentportal.RecordAccountRefusal(err)
		return func() {}, nil, 1, err
	}
	if lease == nil {
		return release, nil, 1, errors.New(label + " account lease unavailable")
	}
	// The lease supplies the comparison for the selected account. A return
	// here runs the normal lease and private-home cleanup before dispatch.
	if stop, code, err := quotaadvice.BeforeStart(ctx, cfg, lease.LaunchAdvice(), args, headless, false); stop {
		return release, nil, code, err
	}
	if err := rt.Initialize(ctx, lease); err != nil {
		return release, nil, 1, errors.New(label + " leased credentials unavailable")
	}
	return release, lease, 0, nil
}
