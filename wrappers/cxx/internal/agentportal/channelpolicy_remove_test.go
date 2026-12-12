package agentportal

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRemoveChannelPolicyTakesOnlyTheWrappersDropIn(t *testing.T) {
	dir := t.TempDir()
	t.Setenv(channelPolicyDirEnv, dir)
	if err := RemoveChannelPolicy(); err != nil {
		t.Fatalf("nothing installed: %v", err)
	}
	if !ensureChannelPolicy() {
		t.Fatal("drop-in not installed")
	}
	other := filepath.Join(dir, "managed-settings.d", "10-org.json")
	if err := os.WriteFile(other, []byte("{}"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := RemoveChannelPolicy(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(channelPolicyPath()); !os.IsNotExist(err) {
		t.Fatalf("drop-in still there: %v", err)
	}
	if _, err := os.Stat(other); err != nil {
		t.Fatal("the organisation's own drop-in was removed")
	}
}

func TestRemoveChannelPolicyNamesTheFileItCouldNotRemove(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root may write anywhere")
	}
	dir := t.TempDir()
	t.Setenv(channelPolicyDirEnv, dir)
	t.Setenv("PATH", t.TempDir()) // no sudo
	if !ensureChannelPolicy() {
		t.Fatal("drop-in not installed")
	}
	drop := filepath.Dir(channelPolicyPath())
	if err := os.Chmod(drop, 0o500); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(drop, 0o700) })
	if err := RemoveChannelPolicy(); err == nil || !strings.Contains(err.Error(), channelPolicyPath()) {
		t.Fatalf("err = %v", err)
	}
}
