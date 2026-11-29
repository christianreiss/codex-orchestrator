package claude

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

const (
	generationStateFile    = "generation.json"
	generationStateVersion = 1
)

var ErrAuthUploadBlockedByLogout = errors.New("explicit Claude logout became active before auth upload")
var ErrUnusableServerAuth = errors.New("server returned Claude credentials that are not runnable")

// AuthGeneration identifies the exact authoritative Claude-native credential
// content observed before a network call. It deliberately excludes mtimes:
// rewriting byte-identical credentials does not create a new auth generation.
type AuthGeneration struct {
	Exists bool
	Digest string
}

// AuthSnapshot is a coherent read of Claude Code's authoritative credential
// file. Upload contains the same credentials plus the wrapper's stable
// last_refresh generation stamp.
type AuthSnapshot struct {
	Path       string
	Raw        json.RawMessage
	Upload     json.RawMessage
	Generation AuthGeneration
	// ServerDigest is the digest of the last authoritative canonical envelope
	// that materialized this exact native digest. It lets status/bootstrap use a
	// server-comparable digest even though Claude's native file omits fleet fields.
	ServerDigest string
	// LastRefresh is the stable wrapper generation timestamp when available,
	// otherwise the authoritative native file's mtime.
	LastRefresh time.Time
	Usable      bool
}

type generationState struct {
	Version         int    `json:"version,omitempty"`
	Digest          string `json:"digest"`
	LastRefresh     string `json:"last_refresh"`
	CanonicalDigest string `json:"canonical_digest,omitempty"`
	AccountDigest   string `json:"account_digest,omitempty"`
}

func (s AuthSnapshot) DigestForServer() string {
	if validDigest(s.ServerDigest) {
		return s.ServerDigest
	}
	return s.Generation.Digest
}

// AuthPath returns the only credential path Claude Code itself consumes.
// ~/.clx/auth/credentials.json is a retired mirror and never an auth source:
// otherwise a stale sidecar could green-light a missing native file or
// resurrect an intentional Claude logout.
func AuthPath() (string, error) {
	path, _, err := authPaths()
	return path, err
}

func authPaths() (claudePath, clxPath string, err error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", "", err
	}
	return filepath.Join(home, ".claude", ".credentials.json"), filepath.Join(home, ".clx", "auth", "credentials.json"), nil
}

func LocalDigest() (string, error) {
	snap, err := ReadAuthSnapshot(false)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return snap.DigestForServer(), nil
}

// ReadAuth returns the raw bytes of the local credentials.json.
func ReadAuth() (json.RawMessage, error) {
	snap, err := ReadAuthSnapshot(false)
	if err != nil {
		return nil, err
	}
	return snap.Raw, nil
}

// ReadAuthForUpload returns a server-store-ready copy of the authoritative
// credentials. It persists only digest-bound generation metadata; the native
// credential file changes only after the server accepts canonical auth.
func ReadAuthForUpload() (json.RawMessage, string, error) {
	snap, err := ReadAuthSnapshot(true)
	if err != nil {
		return nil, "", err
	}
	return snap.Upload, snap.Path, nil
}

// ReadAuthForUploadSnapshot returns upload bytes and the exact native-file
// generation they came from, then releases its short auth lock. Candidate
// stores that must order against logout use BeginAuthUploadState or
// BeginChangedAuthUploadState and deliberately keep that transaction lease
// through the bounded network call.
func ReadAuthForUploadSnapshot() (AuthSnapshot, error) {
	return ReadAuthSnapshot(true)
}

// ReadAuthForRetrieveSnapshot returns the exact native generation for digest
// comparison while offering a candidate only when the native JSON is
// structurally usable. Invalid JSON therefore remains replaceable by verified
// canonical auth instead of aborting bootstrap during upload normalization.
func ReadAuthForRetrieveSnapshot() (AuthSnapshot, error) {
	return ReadAuthForRetrieveSnapshotContext(context.Background())
}

func ReadAuthForRetrieveSnapshotContext(ctx context.Context) (AuthSnapshot, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return AuthSnapshot{}, err
	}
	defer unlock()
	snap, err := readAuthSnapshotLocked(paths, false)
	if err != nil || !snap.Usable {
		return snap, err
	}
	intent, err := logoutIntentGenerationAt(paths.logout)
	if err != nil {
		return AuthSnapshot{}, err
	}
	if intent.Blocks(snap) {
		// A deferred explicit logout can leave the old native file in place while
		// another Claude child still has it open. It is not a launch candidate,
		// and advertising its digest would let the server answer "valid" without
		// returning a different verified canonical that can recover this host.
		snap.Usable = false
		return snap, nil
	}
	return readAuthSnapshotLocked(paths, true)
}

// ReadAuthForUploadState atomically snapshots the stabilized native upload and
// the exact logout marker bytes used by an explicit store operation.
func ReadAuthForUploadState() (AuthSnapshot, LogoutIntentGeneration, error) {
	paths, unlock, err := lockAuthFiles()
	if err != nil {
		return AuthSnapshot{}, LogoutIntentGeneration{}, err
	}
	defer unlock()
	snap, err := readAuthSnapshotLocked(paths, true)
	if err != nil {
		return AuthSnapshot{}, LogoutIntentGeneration{}, err
	}
	intent, err := logoutIntentGenerationAt(paths.logout)
	if err != nil {
		return AuthSnapshot{}, LogoutIntentGeneration{}, err
	}
	return snap, intent, nil
}

// BeginAuthUploadState takes a linearizable auth+logout-intent snapshot for an
// explicit login/auth-upload and returns an idempotent release function. The
// caller deliberately keeps this lease through AuthStore: an explicit logout
// then orders wholly before or wholly after the store. Existing intent is
// returned unchanged because a later explicitly accepted login may acknowledge
// it with ClearLogoutIntentIfUnchanged.
func BeginAuthUploadState() (AuthSnapshot, LogoutIntentGeneration, func(), error) {
	return BeginChangedAuthUploadStateContext(context.Background())
}

// BeginChangedAuthUploadState is the automatic candidate/post-run spelling.
// Callers abort only when intent.Blocks(snapshot); a different usable native
// generation must be uploaded and may acknowledge the exact marker after the
// server accepts it.
func BeginChangedAuthUploadState() (AuthSnapshot, LogoutIntentGeneration, func(), error) {
	return BeginChangedAuthUploadStateContext(context.Background())
}

func BeginChangedAuthUploadStateContext(ctx context.Context) (AuthSnapshot, LogoutIntentGeneration, func(), error) {
	return beginAuthUploadStateContext(ctx, false)
}

// BeginIdleAuthUploadStateContext refuses any explicit logout before even
// normalizing native auth. Only an interactive/explicit login may acknowledge
// that user intent; an unattended worker can never clear it.
func BeginIdleAuthUploadStateContext(ctx context.Context) (AuthSnapshot, LogoutIntentGeneration, func(), error) {
	return beginAuthUploadStateContext(ctx, true)
}

func beginAuthUploadStateContext(ctx context.Context, rejectLogout bool) (AuthSnapshot, LogoutIntentGeneration, func(), error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return AuthSnapshot{}, LogoutIntentGeneration{}, nil, err
	}
	var once sync.Once
	release := func() { once.Do(unlock) }
	intent, err := logoutIntentGenerationAt(paths.logout)
	if err != nil {
		release()
		return AuthSnapshot{}, LogoutIntentGeneration{}, nil, err
	}
	if rejectLogout && intent.Exists {
		release()
		return AuthSnapshot{}, intent, nil, ErrAuthUploadBlockedByLogout
	}
	snap, err := readAuthSnapshotLocked(paths, true)
	if err != nil {
		release()
		return AuthSnapshot{}, LogoutIntentGeneration{}, nil, err
	}
	return snap, intent, release, nil
}

// ReadAuthSnapshot reads the authoritative native file while holding the short
// cross-process auth lock. When forUpload is true, a missing last_refresh is
// assigned once per native-content digest and persisted in wrapper state. Every
// concurrent reader of identical native content therefore uploads one stable
// generation rather than independently inventing "now".
func ReadAuthSnapshot(forUpload bool) (AuthSnapshot, error) {
	return ReadAuthSnapshotContext(context.Background(), forUpload)
}

// ReadAuthSnapshotContext includes auth-lock contention in the caller deadline.
func ReadAuthSnapshotContext(ctx context.Context, forUpload bool) (AuthSnapshot, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return AuthSnapshot{}, err
	}
	defer unlock()
	return readAuthSnapshotLocked(paths, forUpload)
}

func readAuthSnapshotLocked(paths authFileSet, forUpload bool) (AuthSnapshot, error) {
	raw, info, err := readNative(paths.claude)
	if err != nil {
		return AuthSnapshot{Path: paths.claude}, err
	}
	digest := digestBytes(raw)
	snap := AuthSnapshot{
		Path:        paths.claude,
		Raw:         json.RawMessage(raw),
		Generation:  AuthGeneration{Exists: true, Digest: digest},
		LastRefresh: info.ModTime().UTC(),
		Usable:      isUsableAuth(raw),
	}
	if stamp, err := LastRefreshFromRaw(raw); err == nil {
		snap.LastRefresh = stamp
	}
	if state := readGenerationState(paths.generation); state.Digest == digest || (state.AccountDigest != "" && state.AccountDigest == accountDigest(raw)) {
		if validDigest(state.CanonicalDigest) {
			snap.ServerDigest = state.CanonicalDigest
		}
		if validGenerationStateRefresh(state) {
			if stamp, err := time.Parse(time.RFC3339Nano, state.LastRefresh); err == nil {
				snap.LastRefresh = stamp.UTC()
			}
		}
	}
	if !forUpload {
		return snap, nil
	}

	stamp, err := stableLastRefreshLocked(paths, raw, info, digest)
	if err != nil {
		return AuthSnapshot{}, err
	}
	account, err := extractClaudeFormat(json.RawMessage(raw))
	if err != nil {
		return AuthSnapshot{}, err
	}
	snap.Upload, err = withLastRefresh(account, stamp)
	if err != nil {
		return AuthSnapshot{}, err
	}
	if parsed, parseErr := time.Parse(time.RFC3339Nano, stamp); parseErr == nil {
		snap.LastRefresh = parsed.UTC()
	}
	return snap, nil
}

// ServerAuthMayReplace is the shared materialization gate for bundle, legacy,
// status, and accepted store responses. Only a runner-verified canonical may
// be materialized; unknown/pending/failed lineages are never written.
// A usable newer local login wins over an older canonical unless the API says
// that exact candidate was definitively rejected and the canonical is verified.
func ServerAuthMayReplace(local AuthSnapshot, canonical json.RawMessage, canonicalLastRefresh, verificationState string, candidateRejectedDefinitive bool) bool {
	verificationState = strings.ToLower(strings.TrimSpace(verificationState))
	if verificationState != "verified" {
		return false
	}
	if !local.Generation.Exists || !local.Usable {
		return true
	}
	if candidateRejectedDefinitive && verificationState == "verified" {
		return true
	}
	canonicalRefresh, err := parseISO8601(strings.TrimSpace(canonicalLastRefresh))
	if err != nil {
		canonicalRefresh, err = LastRefreshFromRaw(canonical)
	}
	if err != nil || local.LastRefresh.IsZero() {
		return false
	}
	return !local.LastRefresh.After(canonicalRefresh)
}

// BlockedCanonicalWriteError decides whether a generation-guarded canonical
// write that returned applied=false is safe to skip. A different newer usable
// local generation is a genuine CAS loss and wins. If the request generation is
// still unchanged, however, the write was blocked (normally by an active native
// child) and the caller must fail closed rather than consume credentials the
// server explicitly replaced. Logout intent remains an intentional safe block.
func BlockedCanonicalWriteError(request AuthSnapshot, canonical json.RawMessage, candidateRejectedDefinitive bool) error {
	paths, unlock, err := lockAuthFiles()
	if err != nil {
		return fmt.Errorf("lock Claude credentials after blocked canonical write: %w", err)
	}
	defer unlock()
	latest, err := readAuthSnapshotLocked(paths, false)
	if errors.Is(err, os.ErrNotExist) {
		intent, intentErr := logoutIntentGenerationAt(paths.logout)
		if intentErr != nil {
			return fmt.Errorf("inspect Claude logout intent after blocked canonical write: %w", intentErr)
		}
		if intent.Exists {
			return nil
		}
		return errors.New("canonical Claude credentials were required but local credentials are absent")
	}
	if err != nil {
		return fmt.Errorf("inspect Claude credentials after blocked canonical write: %w", err)
	}
	logoutActive, logoutErr := logoutIntentActiveLocked(paths, latest.Generation)
	if logoutErr != nil {
		return fmt.Errorf("inspect Claude logout intent after blocked canonical write: %w", logoutErr)
	}
	if logoutActive {
		return nil
	}
	if !latest.Usable {
		return errors.New("canonical Claude credentials were required but local credentials are unusable")
	}
	if latest.Generation == request.Generation {
		if candidateRejectedDefinitive {
			return errors.New("the current local Claude credential generation was definitively rejected and canonical repair was blocked by an active child")
		}
		return errors.New("canonical Claude credentials were required but the unchanged local generation could not be replaced while a Claude child was active")
	}

	// A different raw native generation is a genuine newer login and wins. A
	// different wrapper-materialized canonical is safe only when it is strictly
	// newer than this response (or carries identical native credentials). Equal
	// timestamps with different digests are ambiguous runner rotations and must
	// not be reported as successful convergence.
	state := readGenerationState(paths.generation)
	if state.Digest != latest.Generation.Digest || !validDigest(state.CanonicalDigest) {
		return nil
	}
	native, nativeErr := extractClaudeFormat(canonical)
	if nativeErr != nil {
		return fmt.Errorf("normalize blocked canonical Claude credentials: %w", nativeErr)
	}
	if digestBytes(native) == latest.Generation.Digest {
		return nil
	}
	incomingStamp := lastRefreshFromPayload(canonical)
	if !validLogicalRefresh(incomingStamp) || !validGenerationStateRefresh(state) {
		return errors.New("canonical Claude response order is ambiguous because stable last_refresh metadata is missing")
	}
	incomingTime, incomingErr := time.Parse(time.RFC3339Nano, incomingStamp)
	currentTime, currentErr := time.Parse(time.RFC3339Nano, state.LastRefresh)
	if incomingErr != nil || currentErr != nil {
		return errors.New("canonical Claude response order is ambiguous because stable last_refresh metadata is invalid")
	}
	if !incomingTime.Before(currentTime) {
		return errors.New("canonical Claude response order is ambiguous: equal/newer last_refresh has different credential content but was not applied")
	}
	return nil
}

func readNative(path string) ([]byte, os.FileInfo, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close() //nolint:errcheck
	raw, err := io.ReadAll(f)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	return raw, info, nil
}

func WriteAuth(payload json.RawMessage) error {
	_, err := writeAuth(payload, "", nil, false, false)
	return err
}

// WriteAuthIfCurrent applies server-returned auth when the authoritative local
// generation still matches what the request used. On a mismatch, it may also
// advance a prior wrapper-materialized canonical generation when the incoming
// stable last_refresh is strictly newer. Raw native logins never have that
// canonical provenance and therefore still win response-order races.
func WriteAuthIfCurrent(payload json.RawMessage, expected AuthGeneration) (bool, error) {
	return writeAuth(payload, "", &expected, false, false)
}

// WriteAuthIfCurrentWithDigest is WriteAuthIfCurrent plus the API's canonical
// digest, which is persisted only for the matching native generation.
func WriteAuthIfCurrentWithDigest(payload json.RawMessage, canonicalDigest string, expected AuthGeneration) (bool, error) {
	return writeAuth(payload, canonicalDigest, &expected, false, false)
}

// WriteVerifiedServerAuthIfCurrentWithDigest applies a server canonical only
// when its runner verification is explicit. Unlike the generic generation-CAS
// writer, it may recover an explicit logout, but solely with native credentials
// whose digest differs from the exact generation named by the logout marker.
// This prevents a normal launch from resurrecting or re-uploading the bytes the
// user explicitly logged out.
func WriteVerifiedServerAuthIfCurrentWithDigest(
	payload json.RawMessage,
	canonicalDigest string,
	verificationState string,
	expected AuthGeneration,
) (bool, error) {
	if !strings.EqualFold(strings.TrimSpace(verificationState), "verified") {
		return false, nil
	}
	return writeAuth(payload, canonicalDigest, &expected, true, false)
}

// WriteSessionAuthIfCurrentWithDigest adopts a verified canonical during an
// existing session. Unlike launch recovery, it never clears logout intent or
// retries over any changed native generation, including deletion or corruption.
func WriteSessionAuthIfCurrentWithDigest(ctx context.Context, payload json.RawMessage, canonicalDigest, verificationState string, expected AuthGeneration) (AuthGeneration, bool, error) {
	if !expected.Exists || !strings.EqualFold(strings.TrimSpace(verificationState), "verified") {
		return AuthGeneration{}, false, nil
	}
	return writeAuthContext(ctx, payload, canonicalDigest, &expected, false, true)
}

// AdoptAuthForExplicitRecovery is used only by the deliberate recovery command.
// Timestamp ordering is not a decision here; exact native generation, logout
// intent and the idle-child lease remain authoritative.
func AdoptAuthForExplicitRecovery(ctx context.Context, payload json.RawMessage, canonicalDigest, verificationState string, expected AuthGeneration) (AuthGeneration, bool, error) {
	if !expected.Exists || !strings.EqualFold(strings.TrimSpace(verificationState), "verified") || !validDigest(canonicalDigest) {
		return AuthGeneration{}, false, errors.New("explicit recovery requires existing auth and a verified canonical digest")
	}
	return writeAuthContext(ctx, payload, canonicalDigest, &expected, false, true, true)
}

// AcknowledgeAuthGeneration binds an accepted upload to its canonical digest
// without rewriting the native file. A native refresh/login or logout that
// raced the request must remain unacknowledged for the next upload attempt.
func AcknowledgeAuthGeneration(ctx context.Context, expected AuthGeneration, canonicalDigest string) (bool, error) {
	if !expected.Exists || !validDigest(canonicalDigest) {
		return false, nil
	}
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return false, err
	}
	defer unlock()
	current, err := readAuthSnapshotLocked(paths, true)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if current.Generation != expected || !current.Usable {
		return false, nil
	}
	intent, err := logoutIntentGenerationAt(paths.logout)
	if err != nil || intent.Exists {
		return false, err
	}
	state := generationState{
		Version: generationStateVersion, Digest: current.Generation.Digest,
		LastRefresh: current.LastRefresh.UTC().Format(time.RFC3339Nano), CanonicalDigest: canonicalDigest, AccountDigest: accountDigest(current.Raw),
	}
	raw, err := json.Marshal(state)
	if err != nil {
		return false, err
	}
	return true, atomicWriteLocked(paths.generation, raw, 0o600)
}

func writeAuth(payload json.RawMessage, canonicalDigest string, expected *AuthGeneration, allowLogoutRecovery, strictExpected bool) (bool, error) {
	_, applied, err := writeAuthContext(context.Background(), payload, canonicalDigest, expected, allowLogoutRecovery, strictExpected)
	return applied, err
}

func writeAuthContext(ctx context.Context, payload json.RawMessage, canonicalDigest string, expected *AuthGeneration, allowLogoutRecovery, strictExpected bool, requireIdle ...bool) (AuthGeneration, bool, error) {
	if len(payload) == 0 {
		return AuthGeneration{}, false, errors.New("empty auth payload")
	}
	// Claude Code reads ~/.claude/.credentials.json and expects ONLY the
	// claudeAiOauth block. The orchestrator payload may also carry legacy
	// `last_refresh` / `auths` fields. Strip them so Claude does not fall
	// back to the legacy auth flow or show the login wizard.
	toWrite, err := extractClaudeFormat(payload)
	if err != nil {
		if errors.Is(err, ErrUnusableServerAuth) {
			return AuthGeneration{}, false, err
		}
		return AuthGeneration{}, false, fmt.Errorf("auth payload not valid JSON: %w", err)
	}
	if !isUsableAuth(toWrite) {
		return AuthGeneration{}, false, ErrUnusableServerAuth
	}
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return AuthGeneration{}, false, err
	}
	defer unlock()
	var childLease *authChildLease
	if expected == nil || (len(requireIdle) > 0 && requireIdle[0]) {
		childLease, err = tryAcquireAuthChildWriter()
		if err != nil {
			return AuthGeneration{}, false, err
		}
		defer childLease.Close() //nolint:errcheck
	}

	incomingStamp := lastRefreshFromPayload(payload)
	current, err := generationAt(paths.claude)
	if err != nil {
		return AuthGeneration{}, false, err
	}
	commitExpected := expected
	if expected != nil {
		intent, err := logoutIntentGenerationAt(paths.logout)
		if err != nil {
			return AuthGeneration{}, false, err
		}
		if intent.Exists {
			incomingNativeDigest := digestBytes(toWrite)
			if !allowLogoutRecovery || !validDigest(intent.PreviousDigest) || incomingNativeDigest == intent.PreviousDigest || (intent.PreviousAccountDigest != "" && accountDigest(toWrite) == intent.PreviousAccountDigest) {
				return AuthGeneration{}, false, nil
			}
		}
		if current != *expected {
			if strictExpected {
				return AuthGeneration{}, false, nil
			}
			state := readGenerationState(paths.generation)
			if state.Digest != current.Digest || !validDigest(state.CanonicalDigest) || !refreshStrictlyAfter(incomingStamp, state.LastRefresh) {
				return AuthGeneration{}, false, nil
			}
			// Another response for the same request generation committed first.
			// Advance only from that exact wrapper-materialized native generation;
			// commitAuthPairLocked re-checks it after staging to protect a raw login.
			permitted := current
			commitExpected = &permitted
		}
	}

	if current.Exists {
		existing, readErr := os.ReadFile(paths.claude)
		if readErr != nil {
			return AuthGeneration{}, false, readErr
		}
		if digestBytes(existing) != current.Digest {
			return AuthGeneration{}, false, nil
		}
		toWrite, err = mergeNativeAccount(existing, toWrite)
		if err != nil {
			return AuthGeneration{}, false, err
		}
		// Even unconditional writes must protect extras changed while staging.
		if commitExpected == nil {
			observed := current
			commitExpected = &observed
		}
	}
	stamp := incomingStamp
	if stamp == "" {
		stamp = stableTimestamp(time.Now().UTC(), "", false)
	}
	if !validDigest(canonicalDigest) {
		canonicalDigest = digestBytes(payload)
	}
	state := generationState{Version: generationStateVersion, Digest: digestBytes(toWrite), LastRefresh: stamp, CanonicalDigest: canonicalDigest, AccountDigest: accountDigest(toWrite)}
	stateRaw, err := json.Marshal(state)
	if err != nil {
		return AuthGeneration{}, false, err
	}
	applied, err := commitAuthPairLocked(paths, toWrite, stateRaw, commitExpected)
	if err != nil {
		return AuthGeneration{}, false, err
	}
	if !applied {
		return AuthGeneration{}, false, nil
	}
	if err := clearLogoutIntentLocked(paths); err != nil {
		return AuthGeneration{}, false, err
	}
	return AuthGeneration{Exists: true, Digest: digestBytes(toWrite)}, true, nil
}

func refreshStrictlyAfter(candidate, current string) bool {
	if !validLogicalRefresh(candidate) || !validLogicalRefresh(current) {
		return false
	}
	candidateTime, candidateErr := time.Parse(time.RFC3339Nano, candidate)
	currentTime, currentErr := time.Parse(time.RFC3339Nano, current)
	return candidateErr == nil && currentErr == nil && candidateTime.After(currentTime)
}

func generationAt(path string) (AuthGeneration, error) {
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return AuthGeneration{}, nil
	}
	if err != nil {
		return AuthGeneration{}, err
	}
	return AuthGeneration{Exists: true, Digest: digestBytes(raw)}, nil
}

func digestBytes(raw []byte) string {
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func validDigest(value string) bool {
	if len(value) != sha256.Size*2 {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

func stableLastRefreshLocked(paths authFileSet, raw []byte, info os.FileInfo, digest string) (string, error) {
	previous := readGenerationState(paths.generation)
	account := accountDigest(raw)
	if (previous.Digest == digest || (account != "" && previous.AccountDigest == account)) && validGenerationStateRefresh(previous) {
		if previous.Version != generationStateVersion || previous.Digest != digest || previous.AccountDigest != account {
			previous.Version = generationStateVersion
			previous.Digest = digest
			previous.AccountDigest = account
			stateRaw, err := json.Marshal(previous)
			if err != nil {
				return "", err
			}
			if err := atomicWriteLocked(paths.generation, stateRaw, 0o600); err != nil {
				return "", err
			}
		}
		return previous.LastRefresh, nil
	}
	if stamp := lastRefreshFromPayload(raw); stamp != "" {
		return stamp, nil
	}
	previousStamp := ""
	trustPrevious := false
	if validGenerationStateRefresh(previous) {
		previousStamp = previous.LastRefresh
		trustPrevious = trustedGenerationState(previous)
	}
	stamp := stableTimestamp(info.ModTime().UTC(), previousStamp, trustPrevious)
	if IsDeadTokenClear(raw) {
		// A dead-token clear carries no token, so it is never uploaded. Keep
		// the sidecar naming the canonical it replaced: that binding is what
		// PendingRejectedCanonical reports.
		return stamp, nil
	}
	stateRaw, err := json.Marshal(generationState{Version: generationStateVersion, Digest: digest, LastRefresh: stamp, AccountDigest: account})
	if err != nil {
		return "", err
	}
	if err := atomicWriteLocked(paths.generation, stateRaw, 0o600); err != nil {
		return "", err
	}
	return stamp, nil
}

func stableTimestamp(candidate time.Time, previous string, trustPrevious bool) string {
	now := time.Now().UTC()
	if candidate.Year() < 2000 || candidate.After(now.Add(5*time.Minute)) {
		candidate = now
	}
	if prev, err := time.Parse(time.RFC3339Nano, previous); err == nil && !candidate.After(prev) {
		candidate = prev.Add(time.Nanosecond)
		if !trustPrevious && candidate.After(now.Add(5*time.Minute)) {
			candidate = now
		}
	}
	return candidate.UTC().Format(time.RFC3339Nano)
}

func validRefresh(value string) bool {
	if strings.TrimSpace(value) == "" {
		return false
	}
	ts, err := time.Parse(time.RFC3339Nano, value)
	if err != nil {
		return false
	}
	now := time.Now().UTC()
	return ts.Year() >= 2000 && !ts.After(now.Add(5*time.Minute))
}

// validLogicalRefresh validates an ordering stamp without comparing it to the
// local wall clock. A persisted wrapper generation can legitimately appear in
// the future after the host clock moves backwards; the API remains the
// authority for its own +5 minute acceptance bound.
func validLogicalRefresh(value string) bool {
	if strings.TrimSpace(value) == "" {
		return false
	}
	ts, err := time.Parse(time.RFC3339Nano, value)
	return err == nil && ts.Year() >= 2000
}

func validGenerationStateRefresh(state generationState) bool {
	if trustedGenerationState(state) {
		return validLogicalRefresh(state.LastRefresh)
	}
	// Legacy/unversioned metadata retains the historical local-clock sanity
	// check. Reading it once rewrites it into the versioned monotonic format.
	return validRefresh(state.LastRefresh)
}

func trustedGenerationState(state generationState) bool {
	return state.Version == generationStateVersion ||
		(state.Version == 0 && validDigest(state.CanonicalDigest))
}

func lastRefreshFromPayload(payload []byte) string {
	var doc struct {
		LastRefresh string `json:"last_refresh"`
	}
	if json.Unmarshal(payload, &doc) != nil || !validLogicalRefresh(doc.LastRefresh) {
		return ""
	}
	return strings.TrimSpace(doc.LastRefresh)
}

func withLastRefresh(payload json.RawMessage, stamp string) (json.RawMessage, error) {
	var obj map[string]any
	if err := json.Unmarshal(payload, &obj); err != nil {
		return nil, err
	}
	obj["last_refresh"] = stamp
	out, err := json.Marshal(obj)
	if err != nil {
		return nil, err
	}
	return json.RawMessage(out), nil
}

// AuthMatchesCanonical compares the on-disk Claude credential shape with the
// shape WriteAuth would materialize from a fleet payload. Fleet OAuth payloads
// carry last_refresh, while Claude Code's native file must not; comparing raw
// digests would therefore report a permanent false mismatch after every sync.
func AuthMatchesCanonical(path string, payload json.RawMessage) bool {
	local, err := os.ReadFile(path)
	if err != nil {
		return false
	}
	normalized, err := extractClaudeFormat(payload)
	if err != nil {
		return false
	}
	var localDoc, canonicalDoc any
	localAccount, err := extractClaudeFormat(local)
	if err != nil {
		return false
	}
	if err := json.Unmarshal(localAccount, &localDoc); err != nil {
		return false
	}
	if err := json.Unmarshal(normalized, &canonicalDoc); err != nil {
		return false
	}
	return reflect.DeepEqual(localDoc, canonicalDoc)
}

// extractClaudeFormat returns credentials that Claude Code can actually use.
// A native OAuth block wins only when it has an access token. Canonical server
// envelopes also contain a derived auths bearer; that bearer must never rescue
// an empty claudeAiOauth block when it is itself an sk-ant-oat OAuth token,
// because Claude Code cannot consume OAuth from auths or ANTHROPIC_API_KEY.
// Genuine Anthropic API-key payloads remain supported through PreExec.
func extractClaudeFormat(payload json.RawMessage) (json.RawMessage, error) {
	var doc map[string]any
	if err := json.Unmarshal(payload, &doc); err != nil {
		return nil, err
	}
	if oauth, ok := doc["claudeAiOauth"].(map[string]any); ok {
		if token, _ := oauth["accessToken"].(string); strings.TrimSpace(token) != "" {
			out, err := json.Marshal(map[string]any{"claudeAiOauth": oauth})
			if err != nil {
				return nil, err
			}
			return out, nil
		}
	}
	// Remove a present-but-empty native OAuth object before considering a
	// genuine API-key fallback. Leaving it in the native file can make upstream
	// Claude prefer a known-logged-out account shape over the exported key.
	doc = anthropicKeyFields(doc)
	if !hasAnyClaudeToken(doc) {
		return nil, ErrUnusableServerAuth
	}
	out, err := json.Marshal(doc)
	if err != nil {
		return nil, err
	}
	return out, nil
}

func accountDigest(raw json.RawMessage) string {
	account, err := extractClaudeFormat(raw)
	if err != nil {
		return ""
	}
	return digestBytes(account)
}

// anthropicKeyFields keeps only credential shapes already consumed by PreExec.
// OAuth uses its complete native block instead; MCP credentials never travel
// through the fleet account store.
func anthropicKeyFields(doc map[string]any) map[string]any {
	out := map[string]any{}
	for _, key := range []string{"api_key", "anthropic_api_key", "ANTHROPIC_API_KEY"} {
		if value, ok := doc[key]; ok {
			out[key] = value
		}
	}
	if tokens, ok := doc["tokens"].(map[string]any); ok {
		selected := map[string]any{}
		for _, key := range []string{"anthropic_api_key", "ANTHROPIC_API_KEY"} {
			if value, ok := tokens[key]; ok {
				selected[key] = value
			}
		}
		if len(selected) > 0 {
			out["tokens"] = selected
		}
	}
	if auths, ok := doc["auths"].(map[string]any); ok {
		if entry, ok := auths["api.anthropic.com"]; ok {
			out["auths"] = map[string]any{"api.anthropic.com": entry}
		}
	}
	return out
}

// mergeNativeAccount preserves independent credentials from this host only.
// Incoming account bytes were normalized first, so another host's MCP tokens
// and arbitrary server envelope fields can never be imported here.
func mergeNativeAccount(existing, account json.RawMessage) (json.RawMessage, error) {
	var local, managed map[string]any
	if json.Unmarshal(existing, &local) != nil || local == nil {
		return account, nil
	}
	if err := json.Unmarshal(account, &managed); err != nil {
		return nil, err
	}
	for _, key := range []string{"claudeAiOauth", "api_key", "anthropic_api_key", "ANTHROPIC_API_KEY", "last_refresh"} {
		delete(local, key)
	}
	for parent, owned := range map[string][]string{"tokens": {"anthropic_api_key", "ANTHROPIC_API_KEY"}, "auths": {"api.anthropic.com"}} {
		if entries, ok := local[parent].(map[string]any); ok {
			for _, key := range owned {
				delete(entries, key)
			}
			if len(entries) == 0 {
				delete(local, parent)
			}
		}
	}
	for key, value := range managed {
		if key == "tokens" || key == "auths" {
			if entries, ok := local[key].(map[string]any); ok {
				if incoming, ok := value.(map[string]any); ok {
					for name, entry := range incoming {
						entries[name] = entry
					}
					continue
				}
			}
		}
		local[key] = value
	}
	return json.Marshal(local)
}

// HasUsableAuth reports whether Claude Code's authoritative native credential
// file exists, contains a structurally usable token, and is not the exact
// generation governed by an explicit logout marker.
func HasUsableAuth() bool {
	paths, unlock, err := lockAuthFiles()
	if err != nil {
		return false
	}
	defer unlock()
	snap, err := readAuthSnapshotLocked(paths, false)
	if err != nil || !snap.Usable {
		return false
	}
	intent, err := logoutIntentGenerationAt(paths.logout)
	return err == nil && !intent.Blocks(snap)
}

// IsUsableAuthPayload checks a server envelope without touching native files.
func IsUsableAuthPayload(payload json.RawMessage) bool {
	native, err := extractClaudeFormat(payload)
	return err == nil && isUsableAuth(native)
}

func isUsableAuth(raw []byte) bool {
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return false
	}
	return hasAnyClaudeToken(doc)
}

type authFileSet struct {
	claude       string
	clx          string // retired credentials mirror, removed on commit, logout and purge
	generation   string
	logout       string
	purgeRequest string
	lock         string
	sessionLease string
	childLease   string
}

func authFiles() (authFileSet, error) {
	claudePath, clxPath, err := authPaths()
	if err != nil {
		return authFileSet{}, err
	}
	stateDir := filepath.Dir(clxPath)
	return authFileSet{
		claude:       claudePath,
		clx:          clxPath,
		generation:   filepath.Join(stateDir, generationStateFile),
		logout:       filepath.Join(stateDir, "logout-intent.json"),
		purgeRequest: filepath.Join(stateDir, "purge-on-last-exit"),
		lock:         filepath.Join(stateDir, "auth.lock"),
		sessionLease: filepath.Join(filepath.Dir(claudePath), ".clx-auth-sessions.lock"),
		childLease:   filepath.Join(filepath.Dir(claudePath), ".clx-auth-active-child.lock"),
	}, nil
}

func lockAuthFiles() (authFileSet, func(), error) {
	return lockAuthFilesContext(context.Background())
}

func lockAuthFilesContext(ctx context.Context) (authFileSet, func(), error) {
	if err := ctx.Err(); err != nil {
		return authFileSet{}, nil, err
	}
	paths, err := authFiles()
	if err != nil {
		return authFileSet{}, nil, err
	}
	if err := os.MkdirAll(filepath.Dir(paths.lock), 0o700); err != nil {
		return authFileSet{}, nil, err
	}
	f, err := os.OpenFile(paths.lock, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return authFileSet{}, nil, err
	}
	for {
		if err := ctx.Err(); err != nil {
			_ = f.Close()
			return authFileSet{}, nil, err
		}
		err := posix.Flock(int(f.Fd()), posix.LOCK_EX|posix.LOCK_NB)
		if err == nil {
			break
		}
		if !errors.Is(err, syscall.EWOULDBLOCK) && !errors.Is(err, syscall.EAGAIN) && !errors.Is(err, syscall.EINTR) {
			_ = f.Close()
			return authFileSet{}, nil, err
		}
		timer := time.NewTimer(10 * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			_ = f.Close()
			return authFileSet{}, nil, ctx.Err()
		case <-timer.C:
		}
	}
	return paths, func() {
		_ = posix.Flock(int(f.Fd()), posix.LOCK_UN)
		_ = f.Close()
	}, nil
}

func readGenerationState(path string) generationState {
	raw, err := os.ReadFile(path)
	if err != nil {
		return generationState{}
	}
	var state generationState
	if json.Unmarshal(raw, &state) != nil {
		return generationState{}
	}
	return state
}

// commitAuthPairLocked stages both files, commits the generation metadata
// first, and commits the authoritative native file last. Once ~/.claude
// changes, the wrapper-owned companion is already in sync. A crash before the
// final rename can only leave ignored sidecar state.
func commitAuthPairLocked(paths authFileSet, native, state []byte, expected *AuthGeneration) (bool, error) {
	claudeTmp, err := stageFile(paths.claude, native, 0o600)
	if err != nil {
		return false, err
	}
	defer os.Remove(claudeTmp)
	stateTmp, err := stageFile(paths.generation, state, 0o600)
	if err != nil {
		return false, err
	}
	defer os.Remove(stateTmp)

	// Nothing has read the ~/.clx/auth/credentials.json mirror since 0.7.0.
	// Remove a stale copy, refresh token included, instead of refreshing it.
	// os.Remove unlinks a symlink, never its target; failure is harmless.
	_ = os.Remove(paths.clx)
	if err := commitStaged(stateTmp, paths.generation); err != nil {
		return false, err
	}
	// Staging and fsync can take long enough for an upstream Claude process,
	// which cannot honor the wrapper lock, to mint a new login. Re-check at the
	// native commit point so that generation wins too; stale companion state is
	// harmless because readers bind it to the native digest.
	if expected != nil {
		current, err := generationAt(paths.claude)
		if err != nil {
			return false, err
		}
		if current != *expected {
			return false, nil
		}
	}
	if err := commitStaged(claudeTmp, paths.claude); err != nil {
		return false, err
	}
	return true, nil
}

func atomicWriteLocked(path string, body []byte, mode os.FileMode) error {
	tmp, err := stageFile(path, body, mode)
	if err != nil {
		return err
	}
	defer os.Remove(tmp)
	return commitStaged(tmp, path)
}

func stageFile(path string, body []byte, mode os.FileMode) (string, error) {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".*.new")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	ok := false
	defer func() {
		_ = tmp.Close()
		if !ok {
			_ = os.Remove(tmpPath)
		}
	}()
	if err := tmp.Chmod(mode); err != nil {
		return "", err
	}
	if _, err := tmp.Write(body); err != nil {
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		return "", err
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	ok = true
	return tmpPath, nil
}

func commitStaged(tmpPath, path string) error {
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(path))
}

func syncDir(dir string) error {
	f, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer f.Close()
	err = f.Sync()
	// Some Unix filesystems/platforms do not support fsync on directory file
	// descriptors. The attempt still provides durability where supported; these
	// specific portability errors must not make every auth update fail on macOS.
	if errors.Is(err, syscall.EINVAL) || errors.Is(err, syscall.ENOTSUP) {
		return nil
	}
	return err
}

// WriteAssignedAccountIfCurrent uses strict CAS and holds an idle-child lease for account switches.
func WriteAssignedAccountIfCurrent(payload json.RawMessage, digest string, expected AuthGeneration, switching bool) (bool, error) {
	_, wrote, err := writeAuthContext(context.Background(), payload, digest, &expected, false, true, switching)
	return wrote, err
}

// HoldsUnconfirmedLoginOtherThan reports a usable native login that no server
// canonical is bound to (a native rotation or login since the last write or
// acknowledged upload) and that is not the credential pair in assigned.
// Writing assigned over it destroys the only local copy of that login. Only a
// caller whose own exchange shows the server holds or refused it may do so.
func (s AuthSnapshot) HoldsUnconfirmedLoginOtherThan(assigned json.RawMessage) bool {
	return s.Generation.Exists && s.Usable && !validDigest(s.ServerDigest) && !SameCredentialPair(s.Raw, assigned)
}

// WriteSwitchedAccountIfCurrent applies the credentials of a committed live
// account switch while native sessions keep running. Unlike the launch-time
// assignment it takes no idle-child lease: the caller has already waited for
// a turn boundary. The CAS is as strict as the in-session writer, so a native
// rotation that landed after the flush wins and the caller re-flushes. An
// explicit logout is never overridden, and generation.json is committed with
// the native file so the new head counts as server-confirmed.
func WriteSwitchedAccountIfCurrent(ctx context.Context, payload json.RawMessage, canonicalDigest, verificationState string, expected AuthGeneration) (AuthGeneration, bool, error) {
	if !expected.Exists || !strings.EqualFold(strings.TrimSpace(verificationState), "verified") {
		return AuthGeneration{}, false, nil
	}
	return writeAuthContext(ctx, payload, canonicalDigest, &expected, false, true)
}
