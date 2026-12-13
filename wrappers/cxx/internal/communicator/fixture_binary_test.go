package communicator

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

// sharedBuild is the release key and the multicall binary that the process tests
// of one run share. Linking cxx takes a second or more, so it happens once.
var sharedBuild struct {
	keyOnce, buildOnce sync.Once
	pub                ed25519.PublicKey
	priv               ed25519.PrivateKey
	dir, binary        string
	err                error
}

func TestMain(m *testing.M) {
	code := testhome.Run(m)
	if sharedBuild.dir != "" {
		_ = os.RemoveAll(sharedBuild.dir)
	}
	os.Exit(code)
}

// fixtureKey returns the key pair for signed fixture configs and the linker
// flag that makes a binary trust it.
func fixtureKey() (ldflag string, pub ed25519.PublicKey, priv ed25519.PrivateKey) {
	sharedBuild.keyOnce.Do(func() {
		var err error
		if sharedBuild.pub, sharedBuild.priv, err = ed25519.GenerateKey(rand.Reader); err != nil {
			panic(err)
		}
	})
	der, err := x509.MarshalPKIXPublicKey(sharedBuild.pub)
	if err != nil {
		panic(err)
	}
	key := base64.StdEncoding.EncodeToString(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	return "-X github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing.buildPublicKeyB64=" + key, sharedBuild.pub, sharedBuild.priv
}

func buildFixture(src, out, ldflags string) error {
	build := exec.Command("go", "build", "-o", out, "-ldflags", ldflags, "./cmd/cxx")
	build.Dir = src
	if raw, err := build.CombinedOutput(); err != nil {
		return fmt.Errorf("build %s: %w\n%s", src, err, raw)
	}
	return nil
}

// fixtureBinary places the real multicall binary in dir and returns its path
// and the key pair it trusts. It is a hard link: copying an executable while a
// parallel test forks can fail the later exec with "text file busy". Tests may
// rename or remove their link but must not write through it.
func fixtureBinary(t *testing.T, dir string) (string, ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	ldflags, pub, priv := fixtureKey()
	sharedBuild.buildOnce.Do(func() {
		if sharedBuild.dir, sharedBuild.err = os.MkdirTemp("", "cxx-fixture-"); sharedBuild.err != nil {
			return
		}
		sharedBuild.binary = filepath.Join(sharedBuild.dir, "cxx")
		sharedBuild.err = buildFixture("../..", sharedBuild.binary, ldflags)
	})
	if sharedBuild.err != nil {
		t.Fatal(sharedBuild.err)
	}
	binary := filepath.Join(dir, "cxx")
	if err := os.Link(sharedBuild.binary, binary); err != nil {
		t.Fatal(err)
	}
	return binary, pub, priv
}

// fixtureSocket is the owner socket of a child process that runs with
// XDG_RUNTIME_DIR=runtimeRoot, without touching this process's environment.
func fixtureSocket(t *testing.T, runtimeRoot, base string) string {
	t.Helper()
	socket, err := socketPathIn(runtimeRoot, base, "")
	if err != nil {
		t.Fatal(err)
	}
	return socket
}
