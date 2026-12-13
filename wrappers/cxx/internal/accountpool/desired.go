package accountpool

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	engines "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/engine"
)

// DesiredAccount is the account a user or agent chose for the next launch of
// an engine (`<wrapper> accounts use <id>`, or the account_switch tool while
// the engine cannot switch a running session). It is one file per user and
// engine, not per scope: Grok and Kimi give every launch its own home, and the
// choice must reach the next one. The next acquire sends it once as the soft
// `prefer_account_id` and removes it, whatever account the server chose.
type DesiredAccount struct {
	AccountID    int64  `json:"account_id"`
	AccountLabel string `json:"account_label,omitempty"`
	// Server is the first 8 bytes of sha256(base URL), like the binding file
	// name: account IDs belong to one orchestrator.
	Server string `json:"server"`
	SetAt  string `json:"set_at"`
	// By is who recorded it: host (CLI) or agent (MCP tool).
	By string `json:"by,omitempty"`
}

// DesiredMaxAge bounds how long a stored choice waits for its launch. An old
// choice is more likely to surprise than to help.
const DesiredMaxAge = 7 * 24 * time.Hour

// desiredDir is the private directory of the stored choices (tests override).
var desiredDir = func() (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cxx", "accounts"), nil
}

func validDesiredEngine(engine string) bool {
	_, ok := engines.Lookup(engine)
	return ok
}

func serverKey(baseURL string) string {
	sum := sha256.Sum256([]byte(baseURL))
	return hex.EncodeToString(sum[:8])
}

// DesiredPath is the file that holds an engine's next-launch choice.
func DesiredPath(engine string) (string, error) {
	if !validDesiredEngine(engine) {
		return "", errors.New("unknown engine")
	}
	dir, err := desiredDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, engine+".desired"), nil
}

// Desired returns the stored next-launch choice of this engine and server, or
// nil (none, unreadable, another server's or older than DesiredMaxAge).
func (c *Context) Desired() *DesiredAccount {
	if c == nil {
		return nil
	}
	path, err := DesiredPath(c.Engine)
	if err != nil {
		return nil
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var d DesiredAccount
	if json.Unmarshal(raw, &d) != nil || d.AccountID <= 0 || d.Server != serverKey(c.baseURL) {
		return nil
	}
	if at, err := time.Parse(time.RFC3339, d.SetAt); err != nil || time.Since(at) > DesiredMaxAge {
		_ = os.Remove(path)
		return nil
	}
	return &d
}

// SaveDesired records accountID as the next launch's account (atomic, 0600).
func (c *Context) SaveDesired(accountID int64, label, by string) error {
	if c == nil {
		return errors.New("no account pool")
	}
	if accountID <= 0 {
		return errors.New("account id must be positive")
	}
	path, err := DesiredPath(c.Engine)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(DesiredAccount{AccountID: accountID, AccountLabel: label, Server: serverKey(c.baseURL), SetAt: time.Now().UTC().Format(time.RFC3339), By: by})
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return err
	}
	f, err := os.CreateTemp(dir, ".desired-*")
	if err != nil {
		return err
	}
	name := f.Name()
	defer os.Remove(name)
	if err = f.Chmod(0o600); err == nil {
		_, err = f.Write(append(raw, '\n'))
	}
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(name, path)
}

// ClearDesired removes the stored choice and reports whether one was there.
// A choice recorded for another server is left alone.
func (c *Context) ClearDesired() (bool, error) {
	if c == nil {
		return false, nil
	}
	path, err := DesiredPath(c.Engine)
	if err != nil {
		return false, err
	}
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	var d DesiredAccount
	if json.Unmarshal(raw, &d) == nil && d.Server != "" && d.Server != serverKey(c.baseURL) {
		return false, nil
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return false, err
	}
	return true, nil
}

// consumeDesired removes the choice an acquire has just carried, only when it
// is still the one that was sent (a newer `use` in between stays).
func (c *Context) consumeDesired(sent *DesiredAccount) {
	if sent == nil {
		return
	}
	if current := c.Desired(); current != nil && current.AccountID == sent.AccountID && current.SetAt == sent.SetAt {
		_, _ = c.ClearDesired()
	}
}
