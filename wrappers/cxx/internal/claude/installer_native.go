package claude

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/installspace"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/libcselect"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
)

// defaultClaudeRegistry is the npm registry the npm-less install reads. An
// operator mirror set through npm's own environment variable is honored so a
// host that already points npm elsewhere keeps doing so.
const defaultClaudeRegistry = "https://registry.npmjs.org"

// maxClaudeTarball bounds the platform package download (~100 MiB today).
const maxClaudeTarball = 512 << 20

// musl loaders; a present one selects the -musl platform package, as npm's
// libc-aware optionalDependencies resolution would.
var muslLoaderGlob = "/lib/ld-musl-*.so.1"

// claudeMuslLoaderMissing refuses a musl attempt on a host without a musl
// loader and names the file the build needs. Codex's musl build is static and
// needs no such check.
func claudeMuslLoaderMissing(ctx context.Context) error {
	if runtime.GOOS != "linux" || libcselect.Requested(ctx) != libcselect.Musl {
		return nil
	}
	if matches, _ := filepath.Glob(muslLoaderGlob); len(matches) > 0 {
		return nil
	}
	loader := "/lib/ld-musl-x86_64.so.1"
	if runtime.GOARCH == "arm64" {
		loader = "/lib/ld-musl-aarch64.so.1"
	}
	return libcselect.Incompatible(fmt.Errorf("Claude's musl build needs the musl loader %s, which this host lacks; install musl, then run `cxx update`", loader))
}

// claudePlatformPackage names the @anthropic-ai/claude-code optionalDependency
// carrying the native CLI for this host, or "" when none is published.
func claudePlatformPackage() string {
	musl := false
	if runtime.GOOS == "linux" {
		matches, _ := filepath.Glob(muslLoaderGlob)
		musl = len(matches) > 0
	}
	return claudePlatformPackageForOS(runtime.GOOS, runtime.GOARCH, musl)
}

// claudePlatformPackageForOS is the pure goos/goarch mapping behind
// claudePlatformPackage. Windows (win32-<arch>) resolves a package but is not a
// supported platform yet.
func claudePlatformPackageForOS(goos, goarch string, musl bool) string {
	var arch string
	switch goarch {
	case "amd64":
		arch = "x64"
	case "arm64":
		arch = "arm64"
	default:
		return ""
	}
	switch goos {
	case "darwin":
		return "@anthropic-ai/claude-code-darwin-" + arch
	case "windows":
		return "@anthropic-ai/claude-code-win32-" + arch
	case "linux":
		name := "@anthropic-ai/claude-code-linux-" + arch
		if musl {
			name += "-musl"
		}
		return name
	}
	return ""
}

func claudeRegistry() string {
	for _, key := range []string{"npm_config_registry", "NPM_CONFIG_REGISTRY"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			return strings.TrimRight(v, "/")
		}
	}
	return defaultClaudeRegistry
}

// installNativeClaude stages the pinned native Claude CLI without Node.js or
// npm: the @anthropic-ai/claude-code npm package is only a launcher for this
// per-platform binary, so hosts whose OS cannot ship a new enough Node.js
// (e.g. XCP-ng 8.3 dom0, glibc 2.17) can still run it. The tarball is checked
// against the registry's sha512 integrity before anything is extracted.
func installNativeClaude(ctx context.Context, stage, target string) (string, error) {
	pkg := claudePlatformPackageFor(ctx)
	if pkg == "" {
		return "", fmt.Errorf("no native Claude CLI package for %s/%s", runtime.GOOS, runtime.GOARCH)
	}
	registry := claudeRegistry()
	var meta struct {
		Dist struct {
			Tarball      string `json:"tarball"`
			Integrity    string `json:"integrity"`
			UnpackedSize int64  `json:"unpackedSize"`
		} `json:"dist"`
	}
	if err := fetchClaudeJSON(ctx, registry+"/"+pkg+"/"+target, &meta); err != nil {
		return "", fmt.Errorf("read %s@%s metadata: %w", pkg, target, err)
	}
	want, ok := strings.CutPrefix(meta.Dist.Integrity, "sha512-")
	if !ok || meta.Dist.Tarball == "" {
		return "", fmt.Errorf("%s@%s metadata has no sha512 tarball integrity", pkg, target)
	}
	digest, err := base64.StdEncoding.DecodeString(want)
	if err != nil || len(digest) != sha512.Size {
		return "", fmt.Errorf("%s@%s metadata has malformed integrity", pkg, target)
	}

	if err := installspace.Check(ctx, "Claude native", installspace.Need{Path: stage, Bytes: installspace.Size(meta.Dist.UnpackedSize, installspace.Native) + maxClaudeTarball, Inodes: 128}); err != nil {
		return "", err
	}
	tarball := filepath.Join(stage, "package.tgz")
	if err := downloadClaudeTarball(ctx, meta.Dist.Tarball, tarball, digest); err != nil {
		return "", fmt.Errorf("download %s@%s: %w", pkg, target, err)
	}
	defer os.Remove(tarball)
	dest := filepath.Join(stage, "bin", claudeBinaryName(runtime.GOOS))
	if err := extractClaudeBinaryFor(runtime.GOOS, tarball, dest); err != nil {
		return "", fmt.Errorf("extract %s@%s: %w", pkg, target, err)
	}
	return dest, nil
}

func fetchClaudeJSON(ctx context.Context, url string, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return fmt.Errorf("%w: Claude platform package not published", libcselect.ErrUnavailable)
		}
		return fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(out)
}

func downloadClaudeTarball(ctx context.Context, url, dest string, digest []byte) error {
	ctx = updateprogress.WithArtifact(ctx, "package")
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("GET %s: %s", url, resp.Status)
	}
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	h := sha512.New()
	n, copyErr := io.Copy(io.MultiWriter(f, h), io.LimitReader(updateprogress.Reader(ctx, resp.Body, resp.ContentLength), maxClaudeTarball+1))
	if err := f.Close(); copyErr == nil {
		copyErr = err
	}
	if copyErr != nil {
		return copyErr
	}
	if n > maxClaudeTarball {
		return errors.New("tarball exceeds size limit")
	}
	if got := h.Sum(nil); string(got) != string(digest) {
		return errors.New("tarball sha512 does not match registry integrity")
	}
	return nil
}

// claudeBinaryName is the file name of the native CLI: the tarball member is
// package/<name> and the staged file is bin/<name>.
func claudeBinaryName(goos string) string {
	if goos == "windows" {
		return "claude.exe"
	}
	return "claude"
}

// extractClaudeBinary writes only package/claude; every other entry is ignored,
// so the archive can never place a file outside dest.
func extractClaudeBinary(tarball, dest string) error {
	return extractClaudeBinaryFor(runtime.GOOS, tarball, dest)
}

// extractClaudeBinaryFor accepts package/claude, or package/claude.exe on
// Windows only.
func extractClaudeBinaryFor(goos, tarball, dest string) error {
	member := "package/" + claudeBinaryName(goos)
	f, err := os.Open(tarball)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			return errors.New(member + " not found in tarball")
		}
		if err != nil {
			return err
		}
		if hdr.Name != member || hdr.Typeflag != tar.TypeReg {
			continue
		}
		if hdr.Size < 0 || hdr.Size > maxClaudeTarball {
			return errors.New("invalid Claude binary size")
		}
		if err := installspace.Check(context.Background(), "Claude extraction", installspace.Need{Path: filepath.Dir(dest), Bytes: uint64(hdr.Size), Inodes: 1}); err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(dest), 0o755); err != nil {
			return err
		}
		out, err := os.OpenFile(dest, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
		if err != nil {
			return err
		}
		_, copyErr := io.Copy(out, io.LimitReader(tr, maxClaudeTarball))
		if err := out.Close(); copyErr == nil {
			copyErr = err
		}
		return copyErr
	}
}

func claudePlatformPackageFor(ctx context.Context) string {
	name := claudePlatformPackage()
	if runtime.GOOS != "linux" || !libcselect.Attempting(ctx) {
		return name
	}
	name = strings.TrimSuffix(name, "-musl")
	if libcselect.Requested(ctx) == libcselect.Musl {
		name += "-musl"
	}
	return name
}
