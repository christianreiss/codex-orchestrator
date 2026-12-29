package lifecycle

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/authnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/contentnotice"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/summary"
)

func syncError(err error) *communicator.SyncError {
	if err == nil {
		return nil
	}
	wire := &communicator.SyncError{Message: err.Error()}
	var httpErr *orchestrator.HTTPError
	if errors.As(err, &httpErr) {
		wire.HTTP, _ = json.Marshal(httpErr)
	}

	return wire
}
func syncErrorFromWire(wire *communicator.SyncError) error {
	if wire == nil {
		return nil
	}
	var err error = errors.New(wire.Message)
	if len(wire.HTTP) > 0 {
		var h orchestrator.HTTPError
		if json.Unmarshal(wire.HTTP, &h) == nil {
			err = &h
		}
	}

	return err
}
func resourceToWire(r summary.ResourceSync) communicator.ResourceResult {
	return communicator.Resource(r.Checked, r.Updated, r.Err)
}
func resourceFromWire(r communicator.ResourceResult) summary.ResourceSync {
	return summary.ResourceSync{Checked: r.Checked, Updated: r.Updated, Err: r.Err()}
}

func sharedSync(ctx context.Context, client *orchestrator.Client, authPath, operation string, includeAuth, concurrent bool, args []string) (communicator.SyncResult, error) {
	account, session := client.Pool.Binding()
	out, err := communicator.Sync(ctx, client.BaseURL, "claude", authPath, operation, includeAuth, concurrent, args, account, session)
	if err != nil {
		return out, err
	}
	if len(out.Auth) > 0 {
		client.Pool.Observe("/auth", out.Auth)
	}
	return out, syncErrorFromWire(out.Error)
}

// sharedAuthOnly is the warm-cache launch's bootstrap: auth/host/version only,
// content comes from the owner's primed scope.
func sharedAuthOnly(ctx context.Context, client *orchestrator.Client, authPath string, args []string) (communicator.SyncResult, error) {
	account, session := client.Pool.Binding()
	out, err := communicator.SyncAuthOnly(ctx, client.BaseURL, "claude", authPath, args, account, session)
	if err != nil {
		return out, err
	}
	if len(out.Auth) > 0 {
		client.Pool.Observe("/auth", out.Auth)
	}
	return out, syncErrorFromWire(out.Error)
}

// CommunicatorWork reuses the established native writers and auth arbitration.
// It deliberately never enters Run, PreExec, account selection or installation.
func CommunicatorWork(ctx context.Context, cfg *config.Config, req communicator.SyncRequest) communicator.SyncResult {
	// Nothing below reaches the network before the operation runs. In a
	// regular pass the worker's marker then records no upload; in a
	// read-back pass it still holds the earlier one.
	fail := func(err *communicator.SyncError) communicator.SyncResult {
		return communicator.SyncResult{Error: err, NoAuthCandidate: !req.ReconcileOnly}
	}
	if err := claude.GuardFQDN(cfg); err != nil {
		return fail(syncError(err))
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	ca := ""
	if cfg.Orchestrator.CABundlePath != nil {
		ca = *cfg.Orchestrator.CABundlePath
	}
	client, err := orchestrator.New(orchestrator.Options{BaseURL: cfg.Orchestrator.BaseURL, APIKey: cfg.Orchestrator.APIKey, AllowInsecure: cfg.Orchestrator.AllowInsecure, CABundlePath: ca, Logger: logger})
	if err != nil {
		return fail(syncError(err))
	}
	path, err := claude.AuthPath()
	if err != nil {
		return fail(syncError(err))
	}
	client.Pool = accountpool.Load("claude", path, client.BaseURL)
	req.Job.AccountID = workerAccount(req.Job.AccountID, req.Job.SessionID, client.Pool.AccountID)
	if req.Job.AccountID > 0 {
		client.Pool.AccountID = req.Job.AccountID
	}
	client.Pool.SessionID = req.Job.SessionID
	if req.Job.UploadOnly {
		out := uploadRenewedAuth(ctx, client)
		out.AccountID = req.Job.AccountID
		return out
	}
	out := communicator.SyncResult{Resources: map[string]communicator.ResourceResult{}, AccountID: req.Job.AccountID}
	// Claude Code's dead-token clear is never offered as a candidate, so the
	// worker's marker for it records no upload. A marker left by an earlier
	// pass must not turn the heal, and the rejected-canonical report it
	// carries, into a read-back that can never settle (2026-11-29).
	deadClear := (req.Operation == "auth" || req.IncludeAuth) && localDeadTokenClear(path)
	if deadClear {
		req.ReconcileOnly = false
		out.NoAuthCandidate = true
	}
	// A marker naming a generation the server already had records no upload
	// whose outcome matters: no credential the server never saw can be lost
	// with it. The pass runs as a regular one (cxx 0.9.220 left such markers
	// after failed retrieve-only passes, 2026-11-29).
	if req.ReconcileOnly && (req.Operation == "auth" || req.IncludeAuth) && pendingMarkerServerKnown(ctx, path) {
		req.ReconcileOnly = false
		out.PendingResolved = true
	}
	var reconciled *communicator.SyncResult
	if req.ReconcileOnly {
		result := reconcileUnknownAuth(ctx, client, path, req.Operation == "bootstrap")
		if result.Error != nil || result.Deferred || req.Operation == "auth" {
			return result
		}
		reconciled = &result
		req.IncludeAuth = false
	}
	switch req.Operation {
	case "auth":
		result, err := SyncSessionAuth(ctx, client, logger)
		out.Generation = result.Generation.Digest
		out.Uploaded = result.Uploaded
		out.Adopted = result.Adopted
		out.Deferred = result.Deferred
		out.Error = syncError(err)
		out.HostSecure = result.HostSecure
		out.NoAuthCandidate = deadClear || !result.Offered
		if err != nil && result.DeadClear {
			out.RetryAtMs = rejectedCanonicalRetryAt(ctx)
		}
	case "skills":
		before := contentSnapshot()
		result := syncSkills(ctx, client, logger)
		out.Resources["skills"] = resourceToWire(result)
		_ = contentnotice.PublishChanges("claude", agentsPath(), before, contentSnapshot())
	case "bootstrap", "content":
		before := contentSnapshot()
		auth, err, synced, agents, settings, nativeSkills, sessions := bootstrapWithProgress(ctx, client, logger, false, path, req.IncludeAuth, nil, req.Args)
		out.Auth, _ = json.Marshal(auth)
		out.AuthSynced = synced
		out.Sessions, _ = json.Marshal(sessions)
		out.Error = syncError(err)
		if err != nil && deadClear {
			out.RetryAtMs = rejectedCanonicalRetryAt(ctx)
		}
		if claude.HasUsableAuth() {
			ensureOnboardingState(logger)
		}
		if communicator.CachedContent(ctx) {
			// Auth-only: no content was requested or written, so report none
			// (an empty set never marks the scope as freshly synchronized).
			out.Resources = nil
			break
		}
		out.Resources = map[string]communicator.ResourceResult{"agents": resourceToWire(agents), "config": resourceToWire(settings), "skills": resourceToWire(nativeSkills)}
		if req.Operation == "content" {
			// MCP-served Skills leave no file behind; the /skills fingerprint is
			// what tells a running session that skill_list changed.
			nativeSkills = combineResourceSync(nativeSkills, syncSkills(ctx, client, logger))
		}
		// Running sessions loaded the previous content at startup. A launching
		// session primes itself after this pass, so only its peers are told.
		_ = contentnotice.PublishChanges("claude", agentsPath(), before, contentSnapshot())
		out.Resources["skills"] = resourceToWire(nativeSkills)
	default:
		out.Error = &communicator.SyncError{Message: "unsupported sync operation"}
	}
	if reconciled != nil {
		out.Auth = reconciled.Auth
		out.AuthSynced = reconciled.Adopted
		out.Uploaded = reconciled.Uploaded
		out.Adopted = reconciled.Adopted
		out.Generation = reconciled.Generation
		out.HostSecure = reconciled.HostSecure
		// The rest of the pass was content only and sent no candidate.
		out.PendingResolved = reconciled.PendingResolved
		out.NoAuthCandidate = out.NoAuthCandidate || reconciled.NoAuthCandidate
	}
	return out
}

// pendingMarkerServerKnown reports a pending-auth marker that names the
// current, usable credentials file while generation.json binds that exact
// content to a verified canonical digest (materialized from the server, or
// acknowledged after an accepted upload). The server held these credentials
// before any upload the marker may record, so no rotated token the server
// never saw can be lost with it. Unreadable files, invalid markers and an
// unbound generation keep the marker.
func pendingMarkerServerKnown(ctx context.Context, path string) bool {
	if current, err := claude.AuthPath(); err != nil || current != path {
		return false
	}
	pending := communicator.PendingMarkerGeneration(path)
	if pending == "" || pending == "invalid" {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	snap, err := claude.ReadAuthSnapshotContext(ctx, false)
	return err == nil && snap.Usable && snap.Generation.Exists && snap.Generation.Digest == pending && snap.ServerDigest != ""
}

// workerAccount is the account a worker request carries. A live switch moves
// every session of the scope together and the binding file follows it, while
// a watch registered before the switch still names the previous account. The
// server resolves a leased request from its session, so for a leased job the
// current binding wins over the job's snapshot.
func workerAccount(job int64, session string, bound int64) int64 {
	if session != "" && bound > 0 {
		return bound
	}
	return job
}

// A previous write may have committed. A readback can acknowledge the same
// verified credential pair; a different head is not permission to replay it.
func reconcileUnknownAuth(ctx context.Context, client *orchestrator.Client, path string, bootstrap bool) communicator.SyncResult {
	snapshot, err := claude.ReadAuthSnapshotContext(ctx, false)
	generation := snapshot.Generation
	same := func(payload json.RawMessage) bool { return claude.SameCredentialPair(snapshot.Raw, payload) }
	acknowledge := func(digest string) (bool, error) { return claude.AcknowledgeAuthGeneration(ctx, generation, digest) }
	out := communicator.SyncResult{Generation: generation.Digest, Deferred: true}
	if err != nil {
		out.Error = syncError(err)
		return out
	}
	if client.Pool == nil {
		client.Pool = accountpool.Load("claude", path, client.BaseURL)
	}
	account, session := client.Pool.Binding()
	resp, err := client.AuthRetrieve(ctx, "")
	if err != nil {
		out.Error = syncError(err)
		return out
	}
	out.Error = &communicator.SyncError{Message: "Previous auth upload outcome remains unknown; local credentials retained; inspect with clx auth-reconcile"}
	currentAccount, currentSession := client.Pool.Binding()
	if resp == nil || (resp.Engine != "" && resp.Engine != "claude") || resp.VerificationState != "verified" {
		return out
	}
	if same(resp.Auth) {
		digest := resp.CanonicalDigest
		if digest == "" {
			digest = resp.Digest
		}
		acknowledged, err := acknowledge(digest)
		out.Error = syncError(err)
		out.Deferred = !acknowledged
		out.Uploaded = acknowledged
		// The server holds exactly these credentials, verified: whatever the
		// interrupted store did, nothing of it is unknown any more, even when
		// the acknowledgement itself is held (logout intent, no canonical
		// digest in the answer). The read-back sent nothing.
		out.PendingResolved, out.NoAuthCandidate = true, true
	} else {
		// Identical verified credentials retain the existing acknowledgement
		// behavior even for legacy/unbound jobs. Replacing credentials needs
		// an unchanged explicit binding; a newly selected account is not proof.
		if resp.AccountID != account || currentAccount != account || currentSession != session {
			return out
		}
		// Readback is never permission to retry the interrupted store. A verified,
		// strictly newer canonical can replace only the exact local generation we
		// observed, through the existing writer that preserves logout/native races.
		serverStamp, serverErr := claude.LastRefreshFromRaw(resp.Auth)
		if serverErr != nil {
			serverStamp, serverErr = time.Parse(time.RFC3339Nano, resp.CanonicalLastRefresh)
		}
		if !snapshot.Usable || snapshot.LastRefresh.IsZero() || serverErr != nil || !serverStamp.After(snapshot.LastRefresh) ||
			serverStamp.Before(time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC)) || serverStamp.After(time.Now().Add(5*time.Minute)) ||
			!claude.ServerAuthMayReplace(snapshot, resp.Auth, resp.CanonicalLastRefresh, resp.VerificationState, false) {
			return out
		}
		adopted, applied, applyErr := claude.WriteSessionAuthIfCurrentWithDigest(ctx, resp.Auth, resp.CanonicalDigest, resp.VerificationState, generation)
		if applyErr != nil {
			out.Error = syncError(applyErr)
			return out
		}
		if !applied {
			return out
		}
		out.Generation = adopted.Digest
		out.Adopted = true
		out.AuthSynced = true
		out.Deferred = false
		out.Error = nil
		// A verified newer head replaced the interrupted generation.
		out.PendingResolved, out.NoAuthCandidate = true, true
		_ = authnotice.Publish("claude", out.Generation)
	}
	out.Auth, _ = json.Marshal(resp)
	if secure, known := resp.HostSecurity(); known {
		out.HostSecure = &secure
	}
	if bootstrap && out.Deferred && out.Error == nil {
		out.Error = &communicator.SyncError{Message: "Auth changed during upload reconciliation"}
	}
	return out
}

// contentSnapshot digests what a content pass may rewrite, per notice kind.
// ~/.claude.json is left out: Claude Code rewrites it constantly on its own.
func contentSnapshot() contentnotice.Snapshot {
	home, _ := os.UserHomeDir()
	dir := filepath.Join(home, ".claude")
	return contentnotice.Capture(map[string][]string{
		contentnotice.KindInstructions: {agentsPath()},
		contentnotice.KindSkills:       {skillsDigestPath(), filepath.Join(dir, "skills")},
		contentnotice.KindConfig:       {settingsPath(), filepath.Join(dir, "agents"), filepath.Join(dir, "commands"), filepath.Join(dir, "output-styles")},
	})
}
