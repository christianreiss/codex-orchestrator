package codex

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/httpguard"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/update"
)

const pilotVersion = "0.171.0"

type portFile struct{ Member, Dest string }
type pilotPort struct {
	Name   string
	SHA256 string
	Files  []portFile
}

// The deployment publisher reads the same manifest as the signed wrapper.
//
//go:embed pfsense-ports.json
var pilotManifest []byte

var pilotPorts = func() []pilotPort {
	var ports []pilotPort
	if err := json.Unmarshal(pilotManifest, &ports); err != nil {
		panic(err)
	}
	return ports
}()

func releaseForPlatform(ctx context.Context, target string) (Release, error) {
	if runtime.GOOS != "freebsd" {
		return releaseForReconcile(ctx, target)
	}
	product, err := os.ReadFile("/etc/product_name")
	if err != nil || strings.TrimSpace(string(product)) != "pfSense" || runtime.GOARCH != "amd64" {
		return Release{}, errors.New("native Codex pilot requires pfSense CE amd64")
	}
	version, err := os.ReadFile("/etc/version")
	if err != nil || strings.TrimSpace(string(version)) != "2.9.0-RELEASE" {
		return Release{}, errors.New("native Codex pilot requires pfSense CE 2.9.0")
	}
	abi, err := exec.CommandContext(ctx, "/sbin/sysctl", "-n", "kern.osreldate").Output()
	if err != nil || strings.TrimSpace(string(abi)) != "1600018" {
		return Release{}, errors.New("native Codex pilot requires FreeBSD OSVERSION 1600018")
	}
	requested := strings.TrimPrefix(strings.TrimPrefix(target, "rust-"), "v")
	if requested != "" && requested != "latest" && requested != pilotVersion {
		return Release{}, fmt.Errorf("pfSense CE pilot provides Codex %s, host requested %s", pilotVersion, target)
	}
	return Release{TagName: "rust-v" + pilotVersion}, nil
}

// Execute the ELF directly so current_exe identifies the embedded client,
// and scope the library mappings to that image so its tools use system libraries.
const pfSenseCodexLauncher = `#!/bin/sh
dir=${0%/*}
PATH="$dir:$PATH"; export PATH
export LD_LIBMAP="${LD_LIBMAP:+$LD_LIBMAP
}[$dir/codex.bin]
libdbus-1.so.3 $dir/lib/libdbus-1.so.3
libonig.so.5 $dir/lib/libonig.so.5"
exec "$dir/codex.bin" "$@"
`

func installPfSensePort(ctx context.Context, cfg *config.Config, dir string) error {
	if cfg == nil {
		return errors.New("pfSense package download requires the signed host configuration")
	}
	base, err := httpguard.BaseURL(cfg.Orchestrator.BaseURL)
	if err != nil {
		return err
	}
	client, err := update.DirectHTTPClient(cfg)
	if err != nil {
		return err
	}
	if strings.ContainsAny(dir, " \t\r\n,=[]#") {
		return fmt.Errorf("pfSense engine prefix contains characters unsupported by FreeBSD LD_LIBMAP: %q", dir)
	}
	if err := os.Mkdir(filepath.Join(dir, "lib"), 0700); err != nil {
		return err
	}
	archive := filepath.Join(dir, "port.pkg")
	defer os.Remove(archive)
	for _, port := range pilotPorts {
		url := base.JoinPath("wrapper/v2/ports/pfsense", port.SHA256+".pkg")
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, url.String(), nil)
		if err != nil {
			return err
		}
		req.Header.Set("X-API-Key", cfg.Orchestrator.APIKey)
		communicator.SetAPIHeader(req.Header)
		if err := downloadToFile(ctx, client, req, archive); err != nil {
			return err
		}
		hash, err := sha256File(archive)
		if err != nil {
			return err
		}
		if hash != port.SHA256 {
			return fmt.Errorf("FreeBSD package %s: SHA-256 mismatch", port.Name)
		}
		for _, file := range port.Files {
			out, err := os.OpenFile(filepath.Join(dir, file.Dest), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0700)
			if err != nil {
				return err
			}
			// Explicit members streamed to caller-created files: pkg scripts and archive
			// paths never execute or modify the appliance package database.
			cmd := exec.CommandContext(ctx, "/usr/bin/tar", "-xOf", archive, "/usr/local/"+file.Member)
			cmd.Stdout = out
			if err := errors.Join(cmd.Run(), out.Close()); err != nil {
				return fmt.Errorf("extract %s: %w", file.Member, err)
			}
		}
	}
	if err := os.WriteFile(filepath.Join(dir, "codex"), []byte(pfSenseCodexLauncher), 0700); err != nil {
		return err
	}
	// The companion is a leaf process and can keep the per-image loader path.
	companionLauncher := "#!/bin/sh\ndir=${0%/*}\nexec /libexec/ld-elf.so.1 -o \"LIBRARY_PATH=$dir/lib\" \"$dir/" + codeModeHostBinName + ".bin\" \"$@\"\n"
	if err := os.WriteFile(filepath.Join(dir, codeModeHostBinName), []byte(companionLauncher), 0700); err != nil {
		return err
	}
	if err := exec.CommandContext(ctx, filepath.Join(dir, "rg"), "--version").Run(); err != nil {
		return fmt.Errorf("pfSense ripgrep probe: %w", err)
	}
	return os.WriteFile(filepath.Join(dir, standaloneReceipt), []byte("v1\n"), 0600)
}

// The old launcher reports the right version but cannot start Code Mode.
func pfSensePortFilesHealthy(cli string) bool {
	launcher, err := os.ReadFile(cli)
	if err != nil || string(launcher) != pfSenseCodexLauncher {
		return false
	}
	dir := filepath.Dir(cli)
	for _, port := range pilotPorts {
		for _, file := range port.Files {
			if !regularFile(filepath.Join(dir, file.Dest), true) {
				return false
			}
		}
	}
	return true
}
