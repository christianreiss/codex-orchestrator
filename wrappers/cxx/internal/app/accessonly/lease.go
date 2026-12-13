package accessonly

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

// LeaseRuntime is the part of an engine's private runtime the launch lease
// writes the leased access-only projection into.
type LeaseRuntime interface {
	Apply(raw json.RawMessage, generation int64) error
}

// StartLease leases this launch's account from pool and applies its
// projection to rt. The engine then runs the quota advice for the leased
// account and initializes its private credentials itself, so the launch
// boundaries stay readable in its run function.
//
// release is never nil; the caller defers it at once (a no-op when no lease
// was taken). A nil lease means the launch ends with code and err.
func StartLease(ctx context.Context, label string, client *orchestrator.Client, pool *accountpool.Context, rt LeaseRuntime) (release func(), lease *accountpool.LeaseResponse, code int, err error) {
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
	return release, lease, 0, nil
}
