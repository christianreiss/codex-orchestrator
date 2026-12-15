// Package update is the one implementation for downloading, validating, and
// atomically installing the shared cxx artifact. Persona packages retain only
// their engine-specific re-exec/auth handoff.
package update

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/installspace"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipv4"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

const (
	downloadTimeout = 5 * time.Minute
	maxBinarySize   = 500 * 1024 * 1024
)

// executable names the running binary; a test points it at a file of its own.
var executable = os.Executable

// signedTarget is the release cfg names. Version, digest and address come from
// the signed configuration only, never from an unsigned answer of the server.
func signedTarget(cfg *config.Config) (binaryURL, expectedSHA, version string, err error) {
	if cfg == nil {
		return "", "", "", errors.New("nil wrapper config")
	}
	if !cfg.Signed() {
		return "", "", "", errors.New("a cxx release can only be installed from a verified signed configuration")
	}
	base, err := url.Parse(cfg.Orchestrator.BaseURL)
	if err != nil {
		return "", "", "", err
	}
	location, err := url.Parse(cfg.Wrapper.BinaryURL)
	if err != nil {
		return "", "", "", err
	}
	if err := validateExpectedSHA(cfg.Wrapper.BinarySHA256); err != nil {
		return "", "", "", err
	}
	return base.ResolveReference(location).String(), cfg.Wrapper.BinarySHA256, cfg.Wrapper.Version, nil
}

// Install replaces this binary with the release the signed cfg names. Every
// update path ends here. Callers decide whether the release is wanted; see
// package selfupdate.
func Install(ctx context.Context, cfg *config.Config, logger *slog.Logger) (result string, retErr error) {
	binaryURL, expectedSHA, targetVersion, err := signedTarget(cfg)
	if err != nil {
		return "", err
	}
	exe, err := executable()
	if err != nil {
		return "", fmt.Errorf("resolve self path: %w", err)
	}
	dest, err := layout.CanonicalExecutable(exe)
	if err != nil {
		return "", fmt.Errorf("resolve canonical wrapper path: %w", err)
	}
	if VerifyChecksum(dest, expectedSHA) == nil {
		return dest, nil
	}
	// Best-effort steps for the console: never an error, never a reason to stop.
	progress := newReporter(cfg, targetVersion)
	progress.phase(ctx, PhaseStarted)
	// Registered first, so it runs last and reports the error as the caller reads it.
	defer func() { progress.failed(ctx, retErr) }()
	ctx, releaseSpace, err := installspace.Lock(ctx)
	if err != nil {
		return "", err
	}
	defer releaseSpace()
	defer func() { retErr = installspace.WriteError("cxx update", dest, retErr) }()
	logger.Info("cxx update starting", "target_version", targetVersion, "url", binaryURL, "platform", runtime.GOOS+"/"+runtime.GOARCH)

	// The communicator updater prefetches the verified artifact while agents
	// run; applying it later is then a local swap.
	if staged, err := StagedPath(expectedSHA); err == nil && VerifyChecksum(staged, expectedSHA) == nil {
		progress.phase(ctx, PhaseDownloaded)
		binary, err := selfCheck(ctx, staged, cfg)
		if err != nil && !errors.Is(err, fs.ErrPermission) {
			return "", err
		}
		// A noexec staging directory falls back to a download elsewhere.
		if err == nil {
			progress.phase(ctx, PhaseVerified)
			if err := swap(ctx, binary, dest, expectedSHA); err != nil {
				return "", err
			}
			progress.phase(ctx, PhaseSwapped)
			logger.Info("cxx update complete from staged artifact", "version", targetVersion, "path", dest)
			return dest, nil
		}
	}

	downloadCtx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	resp, err := download(downloadCtx, cfg, binaryURL, targetVersion)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()

	stageDirs := updateStageDirs(dest)
	tmp, stageIndex, err := createStageFileWithSpace(ctx, stageDirs, dest, installspace.Size(resp.ContentLength, installspace.Wrapper))
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		return "", err
	}
	written, err := io.Copy(tmp, io.LimitReader(updateprogress.Reader(ctx, resp.Body, resp.ContentLength), maxBinarySize+1))
	if err != nil {
		_ = tmp.Close()
		return "", err
	}
	if written > maxBinarySize {
		_ = tmp.Close()
		return "", fmt.Errorf("download binary exceeds %d bytes", maxBinarySize)
	}
	if err := tmp.Close(); err != nil {
		return "", err
	}
	progress.phase(ctx, PhaseDownloaded)
	updateprogress.Emit(ctx, updateprogress.Event{Phase: "verifying"})
	if err := VerifyChecksum(tmpPath, expectedSHA); err != nil {
		return "", err
	}
	checkedPath, cleanup, err := verifyStagedExecutable(downloadCtx, tmpPath, stageDirs[stageIndex+1:], cfg)
	defer cleanup()
	if err != nil {
		return "", err
	}
	// verifyStagedExecutable ran the self-check on checkedPath.
	progress.phase(ctx, PhaseVerified)
	if err := swap(ctx, checkedBinary{checkedPath}, dest, expectedSHA); err != nil {
		return "", err
	}
	progress.phase(ctx, PhaseSwapped)
	logger.Info("cxx update complete", "version", targetVersion, "path", dest)
	return dest, nil
}

// StagedPath names the prefetch location of an artifact: per user, private,
// never under a shared temporary directory.
func StagedPath(expectedSHA string) (string, error) {
	if err := validateExpectedSHA(expectedSHA); err != nil {
		return "", err
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".cxx", "staging", "cxx-"+strings.ToLower(strings.TrimSpace(expectedSHA))), nil
}

// Prefetch downloads and verifies the release cfg names into its staged path without
// installing it. An already staged, verified copy is reused. Older staged
// artifacts are removed once a new one is in place.
func Prefetch(ctx context.Context, cfg *config.Config) (result string, retErr error) {
	binaryURL, expectedSHA, targetVersion, err := signedTarget(cfg)
	if err != nil {
		return "", err
	}
	dest, err := StagedPath(expectedSHA)
	if err != nil {
		return "", err
	}
	if VerifyChecksum(dest, expectedSHA) == nil {
		return dest, nil
	}
	ctx, releaseSpace, err := installspace.Lock(ctx)
	if err != nil {
		return "", err
	}
	defer releaseSpace()
	defer func() { retErr = installspace.WriteError("cxx prefetch", dest, retErr) }()
	if VerifyChecksum(dest, expectedSHA) == nil {
		return dest, nil
	}
	dir := filepath.Dir(dest)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	if err := os.Chmod(dir, 0o700); err != nil {
		return "", err
	}
	downloadCtx, cancel := context.WithTimeout(ctx, downloadTimeout)
	defer cancel()
	resp, err := download(downloadCtx, cfg, binaryURL, targetVersion)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if err := installspace.Ensure(ctx, "cxx prefetch", nil, installspace.Need{Path: dir, Bytes: installspace.Size(resp.ContentLength, installspace.Wrapper), Inodes: 128}); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, ".cxx-*.part")
	if err != nil {
		return "", err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if err := tmp.Chmod(0o755); err != nil {
		_ = tmp.Close()
		return "", err
	}
	written, err := io.Copy(tmp, io.LimitReader(resp.Body, maxBinarySize+1))
	if err == nil && written > maxBinarySize {
		err = fmt.Errorf("download binary exceeds %d bytes", maxBinarySize)
	}
	if err == nil {
		err = tmp.Sync()
	}
	if cerr := tmp.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return "", err
	}
	if err := VerifyChecksum(tmpPath, expectedSHA); err != nil {
		return "", err
	}
	if _, err := selfCheck(downloadCtx, tmpPath, cfg); err != nil {
		return "", err
	}
	if err := os.Rename(tmpPath, dest); err != nil {
		return "", err
	}
	if entries, err := os.ReadDir(dir); err == nil {
		for _, entry := range entries {
			if name := entry.Name(); strings.HasPrefix(name, "cxx-") && filepath.Join(dir, name) != dest {
				_ = os.Remove(filepath.Join(dir, name))
			}
		}
	}
	return dest, nil
}

// download requests the release. It returns the response only for a
// successful answer; the caller closes its body.
func download(ctx context.Context, cfg *config.Config, binaryURL, targetVersion string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, binaryURL, nil)
	if err != nil {
		return nil, err
	}
	if cfg.Orchestrator.APIKey != "" && sameHost(binaryURL, cfg.Orchestrator.BaseURL) {
		req.Header.Set("X-API-Key", cfg.Orchestrator.APIKey)
		communicator.SetAPIHeader(req.Header)
	}
	req.Header.Set("User-Agent", "cxx-update/"+targetVersion)
	client, err := DirectHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	client.CheckRedirect = safeRedirect
	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("download binary: %w", err)
	}
	if resp.StatusCode >= 400 {
		body, _ := io.ReadAll(io.LimitReader(resp.Body, 2048))
		resp.Body.Close()
		return nil, fmt.Errorf("download binary: %w", operatorerror.ParseHTTPResponse(resp.StatusCode, body))
	}
	return resp, nil
}

// checkedBinary is a staged file that passed the self-check of this host.
// swap accepts nothing else, so no path can replace the installed binary
// with an unchecked one.
type checkedBinary struct{ path string }

// selfCheck lets the staged file at path prove itself (checkCandidate).
func selfCheck(ctx context.Context, path string, cfg *config.Config) (checkedBinary, error) {
	if err := checkCandidate(ctx, path, cfg); err != nil {
		return checkedBinary{}, err
	}
	return checkedBinary{path}, nil
}

// swap atomically replaces dest with binary under the target lock. A
// concurrent persona may already have installed the same common bytes.
func swap(ctx context.Context, binary checkedBinary, dest, expectedSHA string) error {
	return layout.WithTargetLock(ctx, dest, func() error {
		if VerifyChecksum(dest, expectedSHA) == nil {
			return nil
		}
		return installVerifiedBinary(ctx, binary.path, dest)
	})
}

func safeRedirect(next *http.Request, via []*http.Request) error {
	return httpguard.ArtifactRedirect(next, via)
}

func VerifyChecksum(path, expected string) error {
	if err := validateExpectedSHA(expected); err != nil {
		return err
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return err
	}
	got := hex.EncodeToString(h.Sum(nil))
	if !strings.EqualFold(got, strings.TrimSpace(expected)) {
		return &checksumError{got, expected}
	}
	return nil
}

type checksumError struct{ got, expected string }

func (e *checksumError) Error() string {
	return fmt.Sprintf("sha256 mismatch: got %s, expected %s", e.got, e.expected)
}

func (e *checksumError) Diagnostic() (string, []string) {
	return "The downloaded update did not pass its integrity check", []string{
		"Retry the download. If it fails again, ask the administrator to check the published binary against the signed release.",
	}
}

func validateExpectedSHA(expected string) error {
	expected = strings.TrimSpace(expected)
	if len(expected) != 64 {
		return errors.New("expected sha256 must be 64 hex chars")
	}
	if _, err := hex.DecodeString(expected); err != nil {
		return errors.New("expected sha256 must be 64 hex chars")
	}
	return nil
}

func installVerifiedBinary(ctx context.Context, source, dest string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if err := installspace.Check(ctx, "cxx install", installspace.Need{Path: filepath.Dir(dest), Bytes: uint64(info.Size()), Inodes: 1}); err != nil {
		return err
	}
	if err := layout.InstallAtomic(source, dest); err != nil {
		return fmt.Errorf("atomic swap failed: %w", err)
	}
	return nil
}

// updateStageDirs lists where a downloaded candidate is written and executed
// for its self-check, in order of preference: beside the install target
// (same filesystem, and it already holds an executable cxx), then the private
// per-user staging directory, and only last the system temporary directory,
// which hardened hosts mount noexec.
func updateStageDirs(dest string) []stageDir {
	dirs := []stageDir{{path: filepath.Dir(dest)}}
	if home, err := os.UserHomeDir(); err == nil && home != "" {
		dirs = append(dirs, stageDir{path: filepath.Join(home, ".cxx", "staging"), create: true})
	}
	return append(dirs, stageDir{path: os.TempDir()})
}

// stageDir is one candidate staging location. Only the private per-user
// staging directory is ever created; the others must already exist.
type stageDir struct {
	path   string
	create bool
}

// createStageFileWithSpace creates a private temporary file in the first
// writable directory of dirs with room for size and reports which one it used.
func createStageFileWithSpace(ctx context.Context, dirs []stageDir, dest string, size uint64) (*os.File, int, error) {
	var errs []error
	for i, dir := range dirs {
		if err := ensureStageDir(dir); err != nil {
			errs = append(errs, err)
			continue
		}
		if dest != "" {
			if err := installspace.Ensure(ctx, "cxx update", nil,
				installspace.Need{Path: dir.path, Bytes: size, Inodes: 128},
				installspace.Need{Path: filepath.Dir(dest), Bytes: size, Inodes: 128}); err != nil {
				errs = append(errs, err)
				continue
			}
		}
		f, err := os.CreateTemp(dir.path, ".cxx-wrapper-*.new")
		if err == nil {
			return f, i, nil
		}
		errs = append(errs, err)
	}
	return nil, -1, fmt.Errorf("no writable staging directory for the cxx update: %w", errors.Join(errs...))
}

func ensureStageDir(dir stageDir) error {
	info, err := os.Stat(dir.path)
	if err == nil {
		if !info.IsDir() {
			return fmt.Errorf("%s is not a directory", dir.path)
		}
		return nil
	}
	if !dir.create {
		return err
	}
	return os.MkdirAll(dir.path, 0o700)
}

// verifyStagedExecutable runs the self-check on path. When the
// kernel refuses to execute it (a noexec mount), the verified bytes are copied
// to the next candidate directory and checked there. It returns the path that
// passed and a cleanup for any extra copy it made.
func verifyStagedExecutable(ctx context.Context, path string, fallbacks []stageDir, cfg *config.Config) (string, func(), error) {
	var copies []string
	cleanup := func() {
		for _, p := range copies {
			_ = os.Remove(p)
		}
	}
	var stagingErrors error
	err := checkCandidate(ctx, path, cfg)
	for err != nil && errors.Is(err, fs.ErrPermission) && len(fallbacks) > 0 {
		dir := fallbacks[0]
		fallbacks = fallbacks[1:]
		next, cerr := copyToStageDir(ctx, path, dir)
		if cerr != nil {
			stagingErrors = errors.Join(stagingErrors, cerr)
			continue
		}
		copies = append(copies, next)
		path = next
		err = checkCandidate(ctx, path, cfg)
	}
	if err != nil {
		if stagingErrors != nil {
			err = fmt.Errorf("cxx staging failed: %w", errors.Join(stagingErrors, err))
		}
		return "", cleanup, err
	}
	return path, cleanup, nil
}

func copyToStageDir(ctx context.Context, source string, dir stageDir) (string, error) {
	if err := ensureStageDir(dir); err != nil {
		return "", err
	}
	info, err := os.Stat(source)
	if err != nil {
		return "", err
	}
	if err := installspace.Check(ctx, "cxx staging copy", installspace.Need{Path: dir.path, Bytes: uint64(info.Size()), Inodes: 1}); err != nil {
		return "", err
	}
	in, err := os.Open(source)
	if err != nil {
		return "", err
	}
	defer in.Close()
	out, err := os.CreateTemp(dir.path, ".cxx-wrapper-*.new")
	if err != nil {
		return "", err
	}
	name := out.Name()
	_, err = io.Copy(out, in)
	if err == nil {
		err = out.Chmod(0o755)
	}
	if cerr := out.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		_ = os.Remove(name)
		return "", err
	}
	return name, nil
}

// HTTPClient returns the wrapper's common orchestrator client, including the
// configured private CA and explicit insecure-mode policy.
func HTTPClient(cfg *config.Config) (*http.Client, error) {
	client, err := DirectHTTPClient(cfg)
	if err != nil {
		return nil, err
	}
	client.Transport = communicator.Wrap(client.Transport)
	return client, nil
}

// DirectHTTPClient uses the configured TLS policy without the local owner.
// Use it for the signed config and verified binary that can repair that owner.
func DirectHTTPClient(cfg *config.Config) (*http.Client, error) {
	tlsConfig := &tls.Config{InsecureSkipVerify: cfg.Orchestrator.AllowInsecure}
	if cfg.Orchestrator.CABundlePath != nil && strings.TrimSpace(*cfg.Orchestrator.CABundlePath) != "" {
		pem, err := os.ReadFile(*cfg.Orchestrator.CABundlePath)
		if err != nil {
			return nil, fmt.Errorf("read CA bundle: %w", err)
		}
		pool, err := x509.SystemCertPool()
		if err != nil || pool == nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, errors.New("CA bundle contains no certificates")
		}
		tlsConfig.RootCAs = pool
	}
	return &http.Client{Timeout: downloadTimeout, CheckRedirect: httpguard.Redirect, Transport: &http.Transport{DialContext: ipv4.PreferDialContext(), TLSClientConfig: tlsConfig}}, nil
}

func sameHost(rawURL, baseURL string) bool {
	a, errA := url.Parse(rawURL)
	b, errB := url.Parse(baseURL)
	return errA == nil && errB == nil && httpguard.SameOrigin(a, b)
}
