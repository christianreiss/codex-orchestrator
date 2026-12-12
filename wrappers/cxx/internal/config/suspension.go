package config

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

// SuspensionFilePattern matches the files RecordSuspension writes.
const SuspensionFilePattern = ".cxx-suspension-*"

// A launch that the server refuses for a fleet-wide suspension leaves a marker.
// The signed config is only renewed by background maintenance, so without the
// marker an API outage right after the refusal would let the engine start again.
func (c *Config) suspensionMarker(dir string) string {
	if c == nil || c.Orchestrator.BaseURL == "" || c.Orchestrator.APIKey == "" {
		return ""
	}
	identity := sha256.Sum256([]byte(strings.TrimRight(c.Orchestrator.BaseURL, "/") + "\x00" + c.Orchestrator.APIKey))
	return filepath.Join(dir, fmt.Sprintf(".cxx-suspension-%x", identity[:16]))
}

// RecordSuspension stores or clears the marker of one engine's state directory.
func RecordSuspension(c *Config, dir string, suspended bool) error {
	path := c.suspensionMarker(dir)
	if path == "" {
		return nil
	}
	if !suspended {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		return nil
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	return os.WriteFile(path, []byte("suspended fleet-wide\n"), 0o600)
}

// SuspensionRecorded reports whether the last server answer was a suspension.
func SuspensionRecorded(c *Config, dir string) (bool, error) {
	path := c.suspensionMarker(dir)
	if path == "" {
		return false, nil
	}
	_, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return err == nil, err
}
