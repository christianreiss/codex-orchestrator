package claude

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"time"
)

const (
	filedAccountFile    = "filed-account.json"
	filedAccountVersion = 1
)

// filedAccountState records the pool account the orchestrator last said the
// local login belongs to: the account an accepted upload was filed under, or
// the account a retrieve matched the local file to. A rotation never changes
// it, a sign-in with another provider account does. It holds no token.
type filedAccountState struct {
	Version    int    `json:"version"`
	AccountID  int64  `json:"account_id"`
	Digest     string `json:"digest,omitempty"`
	RecordedAt string `json:"recorded_at"`
	// LeftAccountID is the account a live switch moved the scope off, at
	// LeftAt (cxx 0.9.222). A switch is written mid-turn, so a refresh of
	// that account that was already in flight can still save its login over
	// the new file; that is a late rotation, not a sign-in.
	LeftAccountID int64  `json:"left_account_id,omitempty"`
	LeftAt        string `json:"left_at,omitempty"`
}

// RecordLeftAccount notes that a live switch moved the scope off accountID.
func RecordLeftAccount(ctx context.Context, accountID int64, now time.Time) error {
	if accountID <= 0 {
		return nil
	}
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return err
	}
	defer unlock()
	path := filedAccountPath(paths)
	state := readFiledAccountState(path)
	if state.AccountID <= 0 {
		// No login on record yet: the account left is the one the file held.
		state.AccountID, state.RecordedAt = accountID, now.UTC().Format(time.RFC3339Nano)
	}
	state.Version, state.LeftAccountID, state.LeftAt = filedAccountVersion, accountID, now.UTC().Format(time.RFC3339Nano)
	raw, err := json.Marshal(state)
	if err != nil {
		return err
	}
	return atomicWriteLocked(path, raw, 0o600)
}

// LeftAccount returns the account RecordLeftAccount noted and when (0: none).
func LeftAccount(ctx context.Context) (int64, time.Time, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return 0, time.Time{}, err
	}
	defer unlock()
	state := readFiledAccountState(filedAccountPath(paths))
	at, err := time.Parse(time.RFC3339Nano, state.LeftAt)
	if state.LeftAccountID <= 0 || err != nil {
		return 0, time.Time{}, nil
	}
	return state.LeftAccountID, at, nil
}

func filedAccountPath(paths authFileSet) string {
	return filepath.Join(filepath.Dir(paths.generation), filedAccountFile)
}

// FiledAccount returns the account recorded by RecordFiledAccount (0: none,
// or an unreadable record).
func FiledAccount(ctx context.Context) (int64, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return 0, err
	}
	defer unlock()
	return readFiledAccountState(filedAccountPath(paths)).AccountID, nil
}

// RecordFiledAccount stores accountID as the account the server holds the
// local login (native generation digest) under, and returns the account
// recorded before (0: none, or an unreadable record). A non-positive
// accountID changes nothing.
func RecordFiledAccount(ctx context.Context, accountID int64, digest string, now time.Time) (int64, error) {
	paths, unlock, err := lockAuthFilesContext(ctx)
	if err != nil {
		return 0, err
	}
	defer unlock()
	path := filedAccountPath(paths)
	previous := readFiledAccountState(path)
	if accountID <= 0 {
		return previous.AccountID, nil
	}
	if !validDigest(digest) {
		digest = ""
	}
	if previous.AccountID == accountID && previous.Digest == digest {
		return previous.AccountID, nil
	}
	raw, err := json.Marshal(filedAccountState{Version: filedAccountVersion, AccountID: accountID, Digest: digest, RecordedAt: now.UTC().Format(time.RFC3339Nano),
		LeftAccountID: previous.LeftAccountID, LeftAt: previous.LeftAt})
	if err != nil {
		return previous.AccountID, err
	}
	return previous.AccountID, atomicWriteLocked(path, raw, 0o600)
}

func readFiledAccountState(path string) filedAccountState {
	raw, err := os.ReadFile(path)
	if err != nil {
		return filedAccountState{}
	}
	var state filedAccountState
	if json.Unmarshal(raw, &state) != nil || state.Version != filedAccountVersion || state.AccountID <= 0 {
		return filedAccountState{}
	}
	return state
}
