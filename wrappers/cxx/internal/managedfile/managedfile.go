// Package managedfile holds the ownership rules an uninstall needs for files
// the fleet writes into an engine's own home.
package managedfile

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// Digest is the hex SHA-256 that ownership records store.
func Digest(body []byte) string {
	sum := sha256.Sum256(body)
	return hex.EncodeToString(sum[:])
}

// Record notes the digest of the fleet document that now stands at its path.
func Record(record, digest string) error {
	if current, err := os.ReadFile(record); err == nil && strings.TrimSpace(string(current)) == digest {
		return nil
	}
	if err := os.MkdirAll(filepath.Dir(record), 0o700); err != nil {
		return err
	}
	return os.WriteFile(record, []byte(digest+"\n"), 0o600)
}

// RemoveUnchanged deletes the document at path if it is still what record
// names, then the record. A document the user edited, or one without a record,
// stays.
func RemoveUnchanged(path, record string) error {
	digest, err := os.ReadFile(record)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	body, err := os.ReadFile(path)
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err == nil && strings.TrimSpace(string(digest)) == Digest(body) {
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	return os.Remove(record)
}

// RemoveIfEmpty deletes a settings file in which no setting is left.
func RemoveIfEmpty(path string) error {
	body, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if body = bytes.TrimSpace(body); len(body) > 0 {
		var object map[string]any
		if json.Unmarshal(body, &object) != nil || len(object) > 0 {
			return nil
		}
	}
	return os.Remove(path)
}

// RemoveSidecars deletes the bookkeeping that cxx keeps beside an engine's
// credential file. The list of memory files stays while it still names one.
func RemoveSidecars(home string) error {
	var errs error
	for _, pattern := range []string{
		config.SuspensionFilePattern,
		".cxx-account-*",
		".cxx-communicator-pending-auth.json",
	} {
		matches, _ := filepath.Glob(filepath.Join(home, pattern))
		for _, path := range matches {
			errs = errors.Join(errs, os.RemoveAll(path))
		}
	}
	manifest := filepath.Join(home, ".cxx-memory-routing.json")
	body, err := os.ReadFile(manifest)
	// Without a manifest nothing is routed any more; the routing pass of the
	// uninstall itself may have created the lock.
	if errors.Is(err, os.ErrNotExist) || err == nil && strings.TrimSpace(string(body)) == "[]" {
		if err == nil {
			errs = errors.Join(errs, os.Remove(manifest))
		}
		if err := os.Remove(filepath.Join(home, ".cxx-memory-routing.lock")); err != nil && !errors.Is(err, os.ErrNotExist) {
			errs = errors.Join(errs, err)
		}
	}
	return errs
}
