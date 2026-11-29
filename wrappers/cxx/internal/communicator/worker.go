package communicator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
)

func acquireScopeLock(ctx context.Context, path string) (*ipc.Lock, error) {
	for {
		lock, err := ipc.TryAcquireExclusivePath(path)
		if !errors.Is(err, ipc.ErrHeld) {
			return lock, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-time.After(25 * time.Millisecond):
		}
	}
}

// WorkerCommand is a private finite dispatcher, entered before persona startup,
// native-entry reconciliation, cron installation or engine maintenance.
func WorkerCommand(ctx context.Context, in io.Reader, out io.Writer, dispatch func(context.Context, *config.Config, SyncRequest) SyncResult) int {
	var req SyncRequest
	if err := json.NewDecoder(io.LimitReader(in, 1<<20)).Decode(&req); err != nil {
		return 1
	}
	if validateJob(req.Job) != nil || os.Getenv("CXX_COMMUNICATOR_SYNC") != "1" {
		return 1
	}
	key, err := signing.PublicKey()
	if err != nil {
		return 1
	}
	cfg, err := config.LoadForEngine(req.Job.Config, key, false, req.Job.Engine)
	if err != nil {
		return 1
	}
	socket, err := resolvedRuntimeSocket(ctx, cfg.Orchestrator.BaseURL)
	if err != nil {
		return 1
	}
	// Held by the worker itself: even if its daemon dies, a replacement owner
	// cannot overlap an already accepted file transaction.
	contentLock, authLock := syncLocks(req)
	if contentLock {
		lock, err := acquireScopeLock(ctx, filepath.Join(filepath.Dir(socket), "sync-"+scopeID(req.Job)+".lock"))
		if err != nil {
			return 1
		}
		defer lock.Release()
	}
	if authLock {
		lock, err := acquireScopeLock(ctx, filepath.Join(filepath.Dir(socket), "auth-"+scopeID(req.Job)+".lock"))
		if err != nil {
			return 1
		}
		defer lock.Release()
	}
	if req.SkipContent {
		ctx = WithCachedContent(ctx)
	}
	if req.Unattended {
		ctx = WithUnattended(ctx)
	}
	Configure(ctx)
	// Configure normally discovers all installed engines. The worker's explicit
	// signed path is authoritative even for --config and isolated test users.
	base := strings.TrimRight(cfg.Orchestrator.BaseURL, "/")
	value, _ := registry.LoadOrStore(base, &endpoint{base: base, path: req.Job.Config, socket: socket, syncProtocol: cfg.Orchestrator.CommunicatorSyncProtocol})
	ep := value.(*endpoint)
	ep.mu.Lock()
	ep.anchor, ep.path = cfg, req.Job.Config
	ep.mu.Unlock()
	os.Setenv("CXX_PROVIDER_ACCOUNT_ID", fmt.Sprint(req.Job.AccountID))
	os.Setenv("CXX_PROVIDER_SESSION_ID", req.Job.SessionID)
	result, err := fencedDispatch(ctx, cfg, req, dispatch)
	if err != nil {
		result = syncFailure(err)
	}
	if json.NewEncoder(out).Encode(result) != nil {
		return 1
	}
	return 0
}

// fencedDispatch runs one pass inside the pending-auth marker bracket.
// Persist only a digest before an auth-capable transaction. A killed worker
// or lost ACK is reconciled by a read before the same candidate is offered
// again. The error is a marker write failure: nothing was dispatched.
func fencedDispatch(ctx context.Context, cfg *config.Config, req SyncRequest, dispatch func(context.Context, *config.Config, SyncRequest) SyncResult) (SyncResult, error) {
	authWork := req.Job.Engine != "grok" && req.Job.Engine != "kimi" && (req.Operation == "auth" || (req.Operation == "bootstrap" && req.IncludeAuth))
	generation := fileGeneration(req.Job.AuthPath)
	if authWork && generation != "" {
		pending := pendingGeneration(req.Job)
		req.ReconcileOnly = pending == generation || pending == "invalid"
		if err := writePending(req.Job, generation); err != nil {
			return SyncResult{}, err
		}
	}
	result := dispatch(ctx, cfg, req)
	if authWork && generation != "" && pendingGeneration(req.Job) == generation && PendingSettled(result, req.ReconcileOnly) {
		_ = os.Remove(pendingPath(req.Job))
	}
	return result, nil
}

// PendingSettled reports whether a finished pass leaves nothing to reconcile
// for the generation it fenced. A pass that offered no candidate never does:
// an error without an HTTP status there (a dead-token heal still waiting, an
// unverified head on a retrieve-only exchange) is not an upload of unknown
// outcome, and keeping the marker for it turned every later pass into a
// read-back that could never settle (2026-11-29). A pass whose persona
// resolved the marker's earlier upload (PendingResolved) is judged like a
// pass without a marker: only its own upload, if any, can still be unknown.
func PendingSettled(result SyncResult, reconcileOnly bool) bool {
	if result.NoAuthCandidate {
		return true
	}
	if result.PendingResolved {
		reconcileOnly = false
	}
	return !ambiguous(result) && (!reconcileOnly || !result.Deferred && result.Error == nil)
}
