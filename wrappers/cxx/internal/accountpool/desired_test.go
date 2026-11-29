package accountpool

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func useDesiredDir(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(t.TempDir(), "accounts")
	previous := desiredDir
	desiredDir = func() (string, error) { return dir, nil }
	t.Cleanup(func() { desiredDir = previous })
	return dir
}

func TestDesiredAccountIsPerEngineAndServer(t *testing.T) {
	dir := useDesiredDir(t)
	grok := Load("grok", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	if grok.Desired() != nil {
		t.Fatal("desired account without a file")
	}
	if err := grok.SaveDesired(5, "b@example.com", "host"); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(filepath.Join(dir, "grok.desired"))
	if err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("desired file: %v %v", info, err)
	}
	if dirInfo, _ := os.Stat(dir); dirInfo.Mode().Perm() != 0o700 {
		t.Fatalf("desired dir mode %v", dirInfo.Mode().Perm())
	}
	// Another launch home of the same engine sees it; another engine or server does not.
	if d := Load("grok", filepath.Join(t.TempDir(), "auth.json"), "https://fleet").Desired(); d == nil || d.AccountID != 5 || d.AccountLabel != "b@example.com" || d.By != "host" {
		t.Fatalf("desired across homes: %+v", d)
	}
	if Load("kimi", filepath.Join(t.TempDir(), "auth.json"), "https://fleet").Desired() != nil {
		t.Fatal("desired account leaked to another engine")
	}
	other := Load("grok", filepath.Join(t.TempDir(), "auth.json"), "https://other-fleet")
	if other.Desired() != nil {
		t.Fatal("desired account leaked to another server")
	}
	if cleared, _ := other.ClearDesired(); cleared {
		t.Fatal("another server cleared the choice")
	}
	if cleared, err := grok.ClearDesired(); !cleared || err != nil || grok.Desired() != nil {
		t.Fatalf("clear: %v %v", cleared, err)
	}
	if cleared, _ := grok.ClearDesired(); cleared {
		t.Fatal("second clear reported a choice")
	}
}

func TestDesiredAccountExpires(t *testing.T) {
	dir := useDesiredDir(t)
	c := Load("codex", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(DesiredAccount{AccountID: 4, Server: serverKey("https://fleet"), SetAt: time.Now().Add(-DesiredMaxAge - time.Hour).UTC().Format(time.RFC3339)})
	if err := os.WriteFile(filepath.Join(dir, "codex.desired"), raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if c.Desired() != nil {
		t.Fatal("expired choice honoured")
	}
	if _, err := os.Stat(filepath.Join(dir, "codex.desired")); !os.IsNotExist(err) {
		t.Fatal("expired choice kept")
	}
}

func TestStartSendsDesiredOnceAndSwitchModes(t *testing.T) {
	useDesiredDir(t)
	c := Load("kimi", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.Capable = true
	c.SwitchModes = []string{"restart"}
	if err := c.SaveDesired(9, "", "agent"); err != nil {
		t.Fatal(err)
	}
	f := &fakeClient{account: 7}
	apply := func(json.RawMessage, string, bool) (bool, error) { return true, nil }
	stop, _, err := c.Start(context.Background(), f, false, apply)
	if err != nil {
		t.Fatal(err)
	}
	stop()
	body := f.bodies[0]
	if body["prefer_account_id"] != int64(9) || body["account_id"] != nil {
		t.Fatalf("acquire body: %v", body)
	}
	// Capable, but no supervisor runs yet: the acquire claims nothing
	// (ArmSwitch states the modes once one does).
	if _, ok := body["switch_modes"]; ok {
		t.Fatalf("switch_modes stated before the supervisor ran: %v", body["switch_modes"])
	}
	// The server chose account 7, not 9: the choice is still spent.
	if c.Desired() != nil {
		t.Fatal("desired account not consumed by the acquire")
	}
	f = &fakeClient{}
	c.SwitchModes = nil
	stop, _, err = c.Start(context.Background(), f, false, apply)
	if err != nil {
		t.Fatal(err)
	}
	stop()
	if _, ok := f.bodies[0]["prefer_account_id"]; ok {
		t.Fatal("preference sent twice")
	}
	if _, ok := f.bodies[0]["switch_modes"]; ok {
		t.Fatal("empty switch_modes sent")
	}
}

func TestStrictBindingKeepsDesiredForALaterLaunch(t *testing.T) {
	useDesiredDir(t)
	c := Load("codex", filepath.Join(t.TempDir(), "auth.json"), "https://fleet")
	c.Capable, c.AccountID = true, 3
	if err := c.SaveDesired(9, "", "host"); err != nil {
		t.Fatal(err)
	}
	f := &fakeClient{account: 3}
	stop, _, err := c.Start(context.Background(), f, true, func(json.RawMessage, string, bool) (bool, error) { return true, nil })
	if err != nil {
		t.Fatal(err)
	}
	stop()
	if f.bodies[0]["account_id"] != int64(3) || f.bodies[0]["prefer_account_id"] != nil {
		t.Fatalf("active sessions not pinned: %v", f.bodies[0])
	}
	if d := c.Desired(); d == nil || d.AccountID != 9 {
		t.Fatal("pinned launch spent the next-launch choice")
	}
}
