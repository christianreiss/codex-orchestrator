package kimi

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/pelletier/go-toml"
)

// A Kimi projection is one set of files in the private home: device_id, the
// primary credential (credentials/kimi-code.json) and, for the .ai region,
// the regional credential the provider key names, plus the provider block of
// config.toml that Configure renders from the same endpoint. kimi-code reads
// them at different times (device id, region and base URL at start, the
// credential on every request), so a set that is half one account and half
// another must never reach a native process.
//
// applyProjection writes the set file by file (each write is an fsynced
// atomic rename) and, when one write fails, puts every file it already
// replaced back and reads them back. The runtime's memory moves only after
// the whole set is on disk. When even the rollback cannot be verified the
// runtime is marked incoherent: no native start is allowed (CoherentForStart)
// until RestoreProjection has written the last complete set again
// (2026-11-29: A .com -> B .ai, the regional write failed, memory said A,
// device and primary credential were B, and kimi-code was resumed).

// ErrProjectionIncoherent: the private home holds parts of two projections.
var ErrProjectionIncoherent = errors.New("Kimi private home holds an incomplete account change")

// Seams for failure injection in tests.
var (
	writeProjectionFile  = AtomicWrite
	removeProjectionFile = os.Remove
)

type projectionFile struct {
	path string
	data []byte
}

type fileSnapshot struct {
	path   string
	data   []byte
	exists bool
}

// projectionFiles is the file set of an envelope, in write order: device id
// first and the credential the native process reads last (the regional one
// when the key names a region, else the primary), so a running process that
// adopts a live-compatible change in place sees the old or the new token.
func (r *Runtime) projectionFiles(envelope AuthEnvelope, credential Credential) ([]projectionFile, string, string, error) {
	data, err := json.Marshal(credential)
	if err != nil {
		return nil, "", "", err
	}
	oauthHost, baseURL, key, err := runtimeAuth(envelope.OAuthHost, envelope.BaseURL)
	if err != nil {
		return nil, "", "", err
	}
	files := []projectionFile{{filepath.Join(r.Home, "device_id"), []byte(envelope.DeviceID)}, {r.AuthPath, data}}
	if key != "oauth/kimi-code" {
		files = append(files, projectionFile{r.regionalPath(key), data})
	}
	return files, oauthHost, baseURL, nil
}

func (r *Runtime) regionalPath(key string) string {
	return filepath.Join(r.Home, "credentials", strings.TrimPrefix(key, "oauth/")+".json")
}

func snapshotFile(path string) (fileSnapshot, error) {
	raw, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return fileSnapshot{path: path}, nil
	}
	if err != nil {
		return fileSnapshot{}, err
	}
	return fileSnapshot{path: path, data: raw, exists: true}, nil
}

func (s fileSnapshot) restore() error {
	if !s.exists {
		if err := removeProjectionFile(s.path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	return writeProjectionFile(s.path, s.data, 0o600)
}

func (s fileSnapshot) holds() bool {
	raw, err := os.ReadFile(s.path)
	if !s.exists {
		return os.IsNotExist(err)
	}
	return err == nil && bytes.Equal(raw, s.data)
}

// applyProjection writes raw's file set all-or-nothing (see above). The
// caller holds whatever serializes the runtime's writers.
func (r *Runtime) applyProjection(raw json.RawMessage) (AuthEnvelope, Credential, error) {
	envelope, credential, err := nativeProjection(raw)
	if err != nil {
		return envelope, credential, err
	}
	files, oauthHost, baseURL, err := r.projectionFiles(envelope, credential)
	if err != nil {
		return envelope, credential, err
	}
	before := make([]fileSnapshot, 0, len(files))
	for _, f := range files {
		snap, err := snapshotFile(f.path)
		if err != nil {
			return envelope, credential, err
		}
		before = append(before, snap)
	}
	for i, f := range files {
		if err := writeProjectionFile(f.path, f.data, 0o600); err != nil {
			if rollbackErr := rollbackProjection(before[:i+1]); rollbackErr != nil {
				r.incoherent = true
				return envelope, credential, fmt.Errorf("%w: %v (rollback: %v)", ErrProjectionIncoherent, err, rollbackErr)
			}
			return envelope, credential, err
		}
	}
	r.oauthHost, r.baseURL, r.deviceID = oauthHost, baseURL, envelope.DeviceID
	r.applied = append(json.RawMessage(nil), raw...)
	r.incoherent = false
	return envelope, credential, nil
}

// rollbackProjection puts the snapshots back (the last one may be a write
// that failed half way) and verifies every file on disk again.
func rollbackProjection(before []fileSnapshot) error {
	var errs []error
	for i := len(before) - 1; i >= 0; i-- {
		if err := before[i].restore(); err != nil {
			errs = append(errs, err)
		}
	}
	for _, s := range before {
		if !s.holds() {
			errs = append(errs, fmt.Errorf("%s not restored", filepath.Base(s.path)))
		}
	}
	return errors.Join(errs...)
}

// credentialsCoherentLocked reports whether device_id and the credential
// files on disk are exactly the projection the runtime last applied.
func (r *Runtime) credentialsCoherentLocked() error {
	if r.incoherent {
		return ErrProjectionIncoherent
	}
	if len(r.applied) == 0 {
		return errors.New("Kimi private home has no projection yet")
	}
	envelope, credential, err := nativeProjection(r.applied)
	if err != nil {
		return err
	}
	files, _, _, err := r.projectionFiles(envelope, credential)
	if err != nil {
		return err
	}
	for _, f := range files {
		if raw, err := os.ReadFile(f.path); err != nil || !bytes.Equal(raw, f.data) {
			return fmt.Errorf("%w: %s does not hold the applied projection", ErrProjectionIncoherent, filepath.Base(f.path))
		}
	}
	return nil
}

// configCoherentLocked reports whether config.toml's managed provider names
// the endpoint and key of the applied projection (Configure renders it).
func (r *Runtime) configCoherentLocked() error {
	oauthHost, baseURL, key, err := runtimeAuth(r.oauthHost, r.baseURL)
	if err != nil {
		return err
	}
	tree, err := toml.LoadFile(filepath.Join(r.Home, "config.toml"))
	if err != nil {
		return fmt.Errorf("Kimi config.toml unreadable: %w", err)
	}
	provider := []string{"providers", "managed:kimi-code"}
	at := func(path ...string) any { return tree.GetPath(append(append([]string(nil), provider...), path...)) }
	if at("base_url") != baseURL || at("oauth", "key") != key || at("oauth", "oauth_host") != oauthHost {
		return fmt.Errorf("%w: config.toml names another endpoint than the credentials", ErrProjectionIncoherent)
	}
	return nil
}

// RestoreProjection makes the credential files the last complete projection
// again when a write left them half changed; nil when they already are.
func (r *Runtime) RestoreProjection() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.restoreProjectionLocked()
}

func (r *Runtime) restoreProjectionLocked() error {
	if r.credentialsCoherentLocked() == nil {
		return nil
	}
	if len(r.applied) == 0 {
		return ErrProjectionIncoherent
	}
	r.incoherent = false
	if _, _, err := r.applyProjection(r.applied); err != nil {
		r.incoherent = true
		return fmt.Errorf("%w: restoring the previous account failed: %v", ErrProjectionIncoherent, err)
	}
	return r.credentialsCoherentLocked()
}

// CoherentForStart is the gate before kimi-code starts (or resumes): the
// credential files are one complete projection and config.toml was rendered
// for its endpoint.
func (r *Runtime) CoherentForStart() error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if err := r.credentialsCoherentLocked(); err != nil {
		return err
	}
	return r.configCoherentLocked()
}
