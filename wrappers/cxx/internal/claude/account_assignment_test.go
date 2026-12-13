package claude

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestAccountAssignmentProtectsActiveChildAndNativeLogin(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	original := json.RawMessage(`{"last_refresh":"2026-09-30T10:00:00Z","claudeAiOauth":{"accessToken":"first-account","refreshToken":"first-refresh","expiresAt":4102444800000}}`)
	if err := seedAuth(original, ""); err != nil {
		t.Fatal(err)
	}
	before, err := ReadAuthForRetrieveSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	child, err := acquireAuthChildShared()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = child.Close() })
	selected := json.RawMessage(`{"last_refresh":"2026-09-29T10:00:00Z","claudeAiOauth":{"accessToken":"second-account","refreshToken":"second-refresh","expiresAt":4102444800000}}`)
	wrote, err := WriteAssignedAccountIfCurrent(selected, "", before.Generation, true)
	if !errors.Is(err, ErrAuthChildActive) || wrote {
		t.Fatalf("active account switch: %v, %v", wrote, err)
	}
	current, err := ReadAuthForRetrieveSnapshot()
	if err != nil || current.Generation != before.Generation {
		t.Fatalf("active credentials changed: %+v, %v", current.Generation, err)
	}
	if err := child.Close(); err != nil {
		t.Fatal(err)
	}
	wrote, err = WriteAssignedAccountIfCurrent(selected, "", before.Generation, true)
	if err != nil || !wrote {
		t.Fatalf("idle account switch: %v, %v", wrote, err)
	}
	before, err = ReadAuthForRetrieveSnapshot()
	if err != nil {
		t.Fatal(err)
	}
	path, err := AuthPath()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, original, 0o600); err != nil {
		t.Fatal(err)
	}
	wrote, err = WriteAssignedAccountIfCurrent(selected, "", before.Generation, true)
	if err != nil || wrote {
		t.Fatalf("racing native login: %v, %v", wrote, err)
	}
	current, err = ReadAuthForRetrieveSnapshot()
	if err != nil || current.Generation == before.Generation {
		t.Fatalf("native login overwritten: %+v, %v", current.Generation, err)
	}
}

// A native rotation the server has not confirmed is the only copy of that
// login. An account assignment may replace a head the wrapper materialized or
// the server acknowledged, never that rotation.
func TestAccountAssignmentRecognizesUnconfirmedNativeRotation(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	head := json.RawMessage(`{"last_refresh":"2026-09-30T10:00:00Z","claudeAiOauth":{"accessToken":"head-access","refreshToken":"head-refresh","expiresAt":4102444800000}}`)
	other := json.RawMessage(`{"last_refresh":"2026-09-30T11:00:00Z","claudeAiOauth":{"accessToken":"other-access","refreshToken":"other-refresh","expiresAt":4102444800000}}`)
	path, err := AuthPath()
	if err != nil {
		t.Fatal(err)
	}
	read := func(label string) AuthSnapshot {
		t.Helper()
		// The launch's bootstrap stabilizes the upload before the assignment
		// snapshot is taken; it must not carry a confirmation forward.
		if _, err := ReadAuthForUploadSnapshot(); err != nil {
			t.Fatalf("%s upload snapshot: %v", label, err)
		}
		snap, err := ReadAuthForRetrieveSnapshot()
		if err != nil {
			t.Fatalf("%s snapshot: %v", label, err)
		}
		return snap
	}

	absent, err := ReadAuthForRetrieveSnapshot()
	if !errors.Is(err, os.ErrNotExist) || absent.HoldsUnconfirmedLoginOtherThan(head) {
		t.Fatalf("first install blocks assignment: %v", err)
	}
	if err := seedAuth(head, ""); err != nil {
		t.Fatal(err)
	}
	if materialized := read("materialized"); materialized.ServerDigest == "" || materialized.HoldsUnconfirmedLoginOtherThan(other) {
		t.Fatalf("wrapper-materialized head blocks assignment: digest=%q", materialized.ServerDigest)
	}
	if err := os.WriteFile(path, []byte(`{"claudeAiOauth":{"accessToken":"head-access","refreshToken":"head-refresh","expiresAt":4102444800000},"mcpOAuth":{"fixture":{"accessToken":"mcp"}}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if extras := read("extras"); extras.HoldsUnconfirmedLoginOtherThan(other) {
		t.Fatal("an unrelated native edit of a confirmed login blocks assignment")
	}

	rotated := []byte(`{"claudeAiOauth":{"accessToken":"rotated-access","refreshToken":"rotated-refresh","expiresAt":4102444800000}}`)
	if err := os.WriteFile(path, rotated, 0o600); err != nil {
		t.Fatal(err)
	}
	native := read("rotated")
	if native.ServerDigest != "" {
		t.Fatalf("native rotation inherited confirmation %q", native.ServerDigest)
	}
	if !native.HoldsUnconfirmedLoginOtherThan(head) {
		t.Fatal("the same account's older head may replace an unconfirmed rotation")
	}
	if !native.HoldsUnconfirmedLoginOtherThan(other) {
		t.Fatal("another account's head may replace an unconfirmed rotation")
	}
	if native.HoldsUnconfirmedLoginOtherThan(json.RawMessage(`{"last_refresh":"2026-10-01T10:00:00Z","claudeAiOauth":{"accessToken":"rotated-access","refreshToken":"rotated-refresh","expiresAt":4102444800000}}`)) {
		t.Fatal("the assigned head is this very credential pair")
	}
	if confirmed, err := AcknowledgeAuthGeneration(context.Background(), native.Generation, strings.Repeat("c", 64)); err != nil || !confirmed {
		t.Fatalf("acknowledge rotation: %v, %v", confirmed, err)
	}
	if acknowledged := read("acknowledged"); acknowledged.HoldsUnconfirmedLoginOtherThan(other) {
		t.Fatal("a server-acknowledged rotation blocks assignment")
	}

	if err := os.WriteFile(path, []byte(`{"claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	cleared, err := ReadAuthForRetrieveSnapshot()
	if err != nil || cleared.HoldsUnconfirmedLoginOtherThan(other) {
		t.Fatalf("a cleared login blocks assignment: %v", err)
	}
}
