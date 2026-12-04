package claude

import (
	"context"
	"crypto/sha512"
	"encoding/base64"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claudekeychain"
)

// keychainProtocolNeedles pin what the macOS Keychain stand-in relies on in
// Claude Code's bundled JS (claudekeychain.VerifiedClaudeVersion):
//   - every credential-store call spawns the bare command "security" (PATH
//     lookup), never an absolute path;
//   - the service name is "Claude Code<OAUTH_FILE_SUFFIX>-credentials" with
//     optional "-<sha8>" and "-overflow-a|b" suffixes, plus a write probe;
//   - exit 44 means "no such item" and 36 "locked"; any other write failure
//     falls back to ~/.claude/.credentials.json.
var keychainProtocolNeedles = []*regexp.Regexp{
	regexp.MustCompile(`"security",\["-i"\]`),
	regexp.MustCompile(`"security",\["find-generic-password","-a",`),
	regexp.MustCompile(`"security",\["add-generic-password","-U","-a",`),
	regexp.MustCompile(`"security",\["delete-generic-password","-a",`),
	regexp.MustCompile("`security find-generic-password -a \"\\$\\{"),
	regexp.MustCompile("`Claude Code\\$\\{[\\w$]+\\(\\)\\.OAUTH_FILE_SUFFIX\\}\\$\\{[\\w$]+\\}\\$\\{[\\w$]+\\}`"),
	regexp.MustCompile(`[\w$]+="-credentials"`),
	regexp.MustCompile("`\\$\\{[\\w$]+\\}-overflow-\\$\\{[\\w$]+\\}`"),
	regexp.MustCompile(`=\["a","b"\]`),
	regexp.MustCompile(`=36,[\w$]+="Claude Code-write-check"`),
	regexp.MustCompile(`[\w$]+=44,[\w$]+=new Set\(\[37,50\]\)`),
	regexp.MustCompile("`\\$\\{[\\w$]+\\.name\\}-with-\\$\\{[\\w$]+\\.name\\}-fallback`"),
	regexp.MustCompile(`OAUTH_FILE_SUFFIX:"-custom-oauth"`),
}

// keychainProtocolForbidden must not appear: an absolute security path would
// bypass the PATH stand-in.
var keychainProtocolForbidden = regexp.MustCompile(`"/usr/bin/security",\[`)

// Opt-in: CLX_KEYCHAIN_CANARY=1 downloads both darwin builds of
// claudekeychain.VerifiedClaudeVersion from the npm registry (sha512-checked,
// never executed) and checks the pinned Keychain protocol. Set
// CLX_KEYCHAIN_CANARY_BINARY to scan one already extracted binary instead.
// Re-run whenever the fleet's Claude Code pin moves, then update
// VerifiedClaudeVersion and docs/interface-clx.md.
func TestClaudeKeychainProtocolCanary(t *testing.T) {
	if local := os.Getenv("CLX_KEYCHAIN_CANARY_BINARY"); local != "" {
		raw, err := os.ReadFile(local)
		if err != nil {
			t.Fatal(err)
		}
		checkKeychainProtocol(t, raw)
		return
	}
	if os.Getenv("CLX_KEYCHAIN_CANARY") != "1" {
		t.Skip("keychain protocol canary requires explicit opt-in")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Minute)
	defer cancel()
	for _, arch := range []string{"arm64", "amd64"} {
		t.Run("darwin-"+arch, func(t *testing.T) {
			pkg := claudePlatformPackageForOS("darwin", arch, false)
			var meta struct {
				Version string `json:"version"`
				Dist    struct {
					Tarball   string `json:"tarball"`
					Integrity string `json:"integrity"`
				} `json:"dist"`
			}
			if err := fetchClaudeJSON(ctx, defaultClaudeRegistry+"/"+pkg+"/"+claudekeychain.VerifiedClaudeVersion, &meta); err != nil {
				t.Fatal(err)
			}
			if meta.Version != claudekeychain.VerifiedClaudeVersion || !strings.HasPrefix(meta.Dist.Tarball, defaultClaudeRegistry+"/") {
				t.Fatalf("unexpected registry metadata %q %q", meta.Version, meta.Dist.Tarball)
			}
			want, ok := strings.CutPrefix(meta.Dist.Integrity, "sha512-")
			digest, err := base64.StdEncoding.DecodeString(want)
			if !ok || err != nil || len(digest) != sha512.Size {
				t.Fatal("malformed integrity")
			}
			dir := t.TempDir()
			tarball := filepath.Join(dir, "package.tgz")
			if err := downloadClaudeTarball(ctx, meta.Dist.Tarball, tarball, digest); err != nil {
				t.Fatal(err)
			}
			bin := filepath.Join(dir, "claude")
			if err := extractClaudeBinaryFor("darwin", tarball, bin); err != nil {
				t.Fatal(err)
			}
			raw, err := os.ReadFile(bin)
			if err != nil {
				t.Fatal(err)
			}
			checkKeychainProtocol(t, raw)
		})
	}
}

func checkKeychainProtocol(t *testing.T, raw []byte) {
	t.Helper()
	if !strings.Contains(string(raw), "Version: "+claudekeychain.VerifiedClaudeVersion) {
		t.Errorf("binary is not Claude Code %s", claudekeychain.VerifiedClaudeVersion)
	}
	for _, needle := range keychainProtocolNeedles {
		if !needle.Match(raw) {
			t.Errorf("keychain protocol changed: %s not found", needle)
		}
	}
	if keychainProtocolForbidden.Match(raw) {
		t.Errorf("Claude Code spawns security by absolute path: the PATH stand-in no longer intercepts it")
	}
}
