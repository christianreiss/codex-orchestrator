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
	raw, err := json.Marshal(filedAccountState{Version: filedAccountVersion, AccountID: accountID, Digest: digest, RecordedAt: now.UTC().Format(time.RFC3339Nano)})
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
