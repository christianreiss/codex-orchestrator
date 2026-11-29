package claude

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// RejectedCanonicalReason is the only reason a host reports: Claude Code
// could not refresh the login the wrapper had installed and cleared both
// tokens (its invalid_grant record, see IsDeadTokenClear).
const RejectedCanonicalReason = "refresh_rejected"

// RejectedCanonicalReportDelay is how long a clear must have lasted before it
// is reported. A host that lost a refresh race to another host clears the same
// way, and the winner's upload normally replaces the shared head within
// seconds; reporting before that would fail a head that is about to be
// superseded anyway. A clear that outlives the delay names a head nobody has
// replaced.
const RejectedCanonicalReportDelay = time.Minute

const (
	rejectedCanonicalFile    = "rejected-canonical.json"
	rejectedCanonicalVersion = 1
)

// RejectedCanonical is the report sent on /auth retrieve and /sync/bootstrap
// as `rejected_canonical`. Digest and LastRefresh name the exact canonical
// generation this wrapper installed (its generation sidecar); AccountUUID is
// the Claude account the cleared record still names. No token travels.
type RejectedCanonical struct {
	Digest      string `json:"digest"`
	LastRefresh string `json:"last_refresh,omitempty"`
	AccountUUID string `json:"account_uuid,omitempty"`
	Reason      string `json:"reason"`
}

// rejectedCanonicalState is the wrapper-owned record of one rejected
// canonical. It is captured while the sidecar still describes the generation
// the wrapper installed, so a later sidecar rewrite cannot lose it, and it
// keeps the first clear time across repeated repairs of the same canonical.
type rejectedCanonicalState struct {
	Version         int    `json:"version"`
	CanonicalDigest string `json:"canonical_digest"`
	LastRefresh     string `json:"last_refresh,omitempty"`
	InstalledDigest string `json:"installed_digest"`
	ClearDigest     string `json:"clear_digest"`
	AccountUUID     string `json:"account_uuid,omitempty"`
	FirstClearedAt  string `json:"first_cleared_at"`
	ReportedAt      string `json:"reported_at,omitempty"`
}

func rejectedCanonicalPath(paths authFileSet) string {
	return filepath.Join(filepath.Dir(paths.generation), rejectedCanonicalFile)
}

// PendingRejectedCanonical returns the report to send, or nil. It reports only
// a canonical this wrapper installed: the native file must be Claude Code's
// dead-token clear and the generation sidecar must still bind the generation
// it replaced to a server canonical digest. A deleted file (a logout), a
// damaged or otherwise unusable file, an explicit logout intent, an unbound
// local login, a clear younger than RejectedCanonicalReportDelay, and a
// canonical already acknowledged by the server all return nil.
func PendingRejectedCanonical(ctx context.Context, now time.Time) (*RejectedCanonical, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return nil, err
	}
	defer unlock()
	state, ok, err := captureRejectedCanonicalLocked(paths, now)
	if err != nil || !ok || state.ReportedAt != "" {
		return nil, err
	}
	first, err := time.Parse(time.RFC3339Nano, state.FirstClearedAt)
	if err != nil || now.Sub(first) < RejectedCanonicalReportDelay {
		return nil, nil
	}
	return &RejectedCanonical{
		Digest:      state.CanonicalDigest,
		LastRefresh: state.LastRefresh,
		AccountUUID: state.AccountUUID,
		Reason:      RejectedCanonicalReason,
	}, nil
}

// RejectedCanonicalDueAt returns when the pending report for the current
// dead-token clear falls due (first clear + RejectedCanonicalReportDelay),
// while it is still too young to send and unanswered. The communicator
// schedules the next pass for that moment instead of waiting for a backoff
// step. ok is false when there is nothing to wait for: no clear this wrapper
// can report, a report already answered, or one that is due now.
func RejectedCanonicalDueAt(ctx context.Context, now time.Time) (time.Time, bool, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return time.Time{}, false, err
	}
	defer unlock()
	state, ok, err := captureRejectedCanonicalLocked(paths, now)
	if err != nil || !ok || state.ReportedAt != "" {
		return time.Time{}, false, err
	}
	first, err := time.Parse(time.RFC3339Nano, state.FirstClearedAt)
	if err != nil {
		return time.Time{}, false, nil
	}
	due := first.Add(RejectedCanonicalReportDelay)
	if !now.Before(due) {
		return time.Time{}, false, nil
	}
	return due, true, nil
}

// MarkRejectedCanonicalReported records that the server answered the report
// for this exact canonical digest, so it is sent once per generation. A
// record for another canonical is left alone.
func MarkRejectedCanonicalReported(ctx context.Context, digest string, now time.Time) error {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	path := rejectedCanonicalPath(paths)
	state := readRejectedCanonicalState(path)
	if state.CanonicalDigest != digest || !validDigest(digest) || state.ReportedAt != "" {
		return nil
	}
	state.ReportedAt = now.UTC().Format(time.RFC3339Nano)
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return atomicWriteLocked(path, raw, 0o600)
}

// captureRejectedCanonicalLocked binds the current dead-token clear to the
// canonical the sidecar names and persists that record. The sidecar is
// authoritative while it describes a different (the replaced) native
// generation; once it no longer does, only a record for this exact clear is
// trusted.
func captureRejectedCanonicalLocked(paths authFileSet, now time.Time) (rejectedCanonicalState, bool, error) {
	raw, info, err := readNative(paths.claude)
	if errors.Is(err, os.ErrNotExist) {
		return rejectedCanonicalState{}, false, nil
	}
	if err != nil {
		return rejectedCanonicalState{}, false, err
	}
	if !IsDeadTokenClear(raw) {
		return rejectedCanonicalState{}, false, nil
	}
	intent, err := logoutIntentGenerationAt(paths.logout)
	if err != nil {
		return rejectedCanonicalState{}, false, err
	}
	if intent.Exists {
		return rejectedCanonicalState{}, false, nil
	}
	clear := digestBytes(raw)
	path := rejectedCanonicalPath(paths)
	previous := readRejectedCanonicalState(path)
	sidecar := readGenerationState(paths.generation)
	if !trustedGenerationState(sidecar) || !validDigest(sidecar.CanonicalDigest) || !validDigest(sidecar.Digest) || sidecar.Digest == clear {
		if previous.Version == rejectedCanonicalVersion && previous.ClearDigest == clear && validDigest(previous.CanonicalDigest) {
			return previous, true, nil
		}
		return rejectedCanonicalState{}, false, nil
	}
	state := rejectedCanonicalState{
		Version:         rejectedCanonicalVersion,
		CanonicalDigest: sidecar.CanonicalDigest,
		InstalledDigest: sidecar.Digest,
		ClearDigest:     clear,
		AccountUUID:     clearedAccountUUID(raw),
		FirstClearedAt:  clearTime(info.ModTime(), now).Format(time.RFC3339Nano),
	}
	if validLogicalRefresh(sidecar.LastRefresh) {
		state.LastRefresh = strings.TrimSpace(sidecar.LastRefresh)
	}
	if previous.Version == rejectedCanonicalVersion && previous.CanonicalDigest == state.CanonicalDigest {
		// The same canonical was repaired onto disk and cleared again: the
		// clear started the first time, and a report already answered stays
		// answered.
		if _, err := time.Parse(time.RFC3339Nano, previous.FirstClearedAt); err == nil {
			state.FirstClearedAt = previous.FirstClearedAt
		}
		state.ReportedAt = previous.ReportedAt
		if previous == state {
			return previous, true, nil
		}
	}
	encoded, err := json.Marshal(state)
	if err != nil {
		return rejectedCanonicalState{}, false, err
	}
	if err := atomicWriteLocked(path, encoded, 0o600); err != nil {
		return rejectedCanonicalState{}, false, err
	}
	return state, true, nil
}

func readRejectedCanonicalState(path string) rejectedCanonicalState {
	raw, err := os.ReadFile(path)
	if err != nil {
		return rejectedCanonicalState{}
	}
	var state rejectedCanonicalState
	if json.Unmarshal(raw, &state) != nil {
		return rejectedCanonicalState{}
	}
	return state
}

func clearTime(modTime, now time.Time) time.Time {
	at := modTime.UTC()
	if at.Year() < 2000 || at.After(now) {
		return now.UTC()
	}
	return at
}

func clearedAccountUUID(raw []byte) string {
	var doc struct {
		OAuth struct {
			AccountUUID string `json:"accountUuid"`
		} `json:"claudeAiOauth"`
	}
	if json.Unmarshal(raw, &doc) != nil {
		return ""
	}
	value := strings.TrimSpace(doc.OAuth.AccountUUID)
	if len(value) > 200 {
		return ""
	}
	return value
}
