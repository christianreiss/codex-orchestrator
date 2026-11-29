package kimi

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

func deviceEnvelope(token, device, oauthHost, baseURL string) json.RawMessage {
	raw, _ := json.Marshal(AuthEnvelope{KimiCode: Credential{Key: token, Scope: "kimi-code", TokenType: "Bearer"}, DeviceID: device, OAuthHost: oauthHost, BaseURL: baseURL})
	return raw
}

func switchLease(account int64, token, device string, generation int64) *accountpool.LeaseResponse {
	return &accountpool.LeaseResponse{AccountID: account, Auth: deviceEnvelope(token, device, "", ""), VerificationState: "verified", CanonicalGeneration: generation, AccessTokenDigest: tokenDigest(token), AccessExpiresAt: time.Now().Add(time.Hour).UTC().Format(time.RFC3339)}
}

func switchRuntime(t *testing.T, account int64, token, device string) *Runtime {
	t.Helper()
	testhome.Isolate(t)
	home := t.TempDir()
	r := &Runtime{Home: home, Dir: t.TempDir(), AuthPath: filepath.Join(home, "credentials", "kimi-code.json"), Pool: &accountpool.Context{AccountID: account}}
	if err := r.materialize(SwitchProjection(switchLease(account, token, device, 5))); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestSwitchApplyRepinsAccountAndResetsGenerations(t *testing.T) {
	deviceA, deviceB := strings.Repeat("a", 32), strings.Repeat("b", 32)
	r := switchRuntime(t, 7, "token-a", deviceA)
	if r.Account() != 7 || r.CredentialDigest() != tokenDigest("token-a") {
		t.Fatalf("materialized %d %s", r.Account(), r.CredentialDigest())
	}
	next := switchLease(8, "token-b", deviceB, 2) // per-account generation, lower than A's 5
	if live, err := r.LiveCompatible(next.Auth); err != nil || live {
		t.Fatalf("another device id must restart: %v %v", live, err)
	}
	// A stale expectation (the file changed since the flush) writes nothing.
	if _, err := r.SwitchApply(context.Background(), next, tokenDigest("other")); !errors.Is(err, ErrSwitchCredentialChanged) {
		t.Fatal(err)
	}
	if r.Account() != 7 || r.CredentialDigest() != tokenDigest("token-a") {
		t.Fatal("refused switch changed the private home")
	}
	digest, err := r.SwitchApply(context.Background(), next, tokenDigest("token-a"))
	if err != nil || digest != tokenDigest("token-b") {
		t.Fatal(digest, err)
	}
	if r.Account() != 8 || r.CredentialDigest() != digest || len(r.issued) != 1 || r.issued[0].Generation != 2 {
		t.Fatalf("switch not recorded: %d %+v", r.Account(), r.issued)
	}
	if raw, _ := os.ReadFile(filepath.Join(r.Home, "device_id")); string(raw) != deviceB {
		t.Fatalf("device id %q", raw)
	}
	// Pinned to B now: a projection of A (pool not yet moved) is refused, and
	// so is B's while the pool still names A.
	r.Pool.AccountID = 7
	if _, err := r.validateProjection(SwitchProjection(switchLease(7, "token-a", deviceA, 6))); err == nil {
		t.Fatal("runtime accepted the account it left")
	}
	r.Pool.AccountID = 8
	if _, err := r.validateProjection(SwitchProjection(switchLease(8, "token-b2", deviceB, 3))); err != nil {
		t.Fatal(err)
	}
}

func TestLiveCompatibleNeedsSameDeviceRegionAndEndpoint(t *testing.T) {
	device := strings.Repeat("c", 32)
	r := switchRuntime(t, 7, "token-a", device)
	for name, tc := range map[string]struct {
		raw  json.RawMessage
		live bool
	}{
		"same device and region":  {deviceEnvelope("token-b", device, "", ""), true},
		"explicit default region": {deviceEnvelope("token-b", device, "https://auth.kimi.com", "https://api.kimi.com/coding/v1"), true},
		"other device":            {deviceEnvelope("token-b", strings.Repeat("d", 32), "", ""), false},
		"other region":            {deviceEnvelope("token-b", device, "https://auth.kimi.ai", "https://api.kimi.ai/coding/v1"), false},
	} {
		live, err := r.LiveCompatible(tc.raw)
		if err != nil || live != tc.live {
			t.Fatalf("%s: %v %v", name, live, err)
		}
	}
	if _, err := r.LiveCompatible(json.RawMessage(`{"kimi_code":{"access_token":"x","refresh_token":"secret"}}`)); err == nil {
		t.Fatal("a refreshable credential is never a switch projection")
	}
}

// A heartbeat that adopted a commit whose answer was lost moves the pool; the
// readiness loop must not rewrite the running process in place, and the
// repair reads the bound account's projection unpinned.
func TestAdoptedBindingNeedsTheRepairNotARefresh(t *testing.T) {
	deviceA, deviceB := strings.Repeat("a", 32), strings.Repeat("b", 32)
	r := switchRuntime(t, 7, "token-a", deviceA)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		lease := switchLease(8, "token-b", deviceB, 3)
		_ = json.NewEncoder(w).Encode(Projection{AccountID: 8, Auth: lease.Auth, VerificationState: "verified", CanonicalGeneration: 3, AccessTokenDigest: lease.AccessTokenDigest, ExpiresAt: lease.AccessExpiresAt})
	}))
	defer server.Close()
	r.Client = &orchestrator.Client{BaseURL: server.URL, HTTP: server.Client()}
	r.Pool.AccountID = 8 // adopted
	if err := r.Refresh(context.Background()); err == nil || FatalAuthError(err) {
		t.Fatalf("refresh must refuse the adopted account without ending the session: %v", err)
	}
	if r.CredentialDigest() != tokenDigest("token-a") {
		t.Fatal("refresh rewrote the running process's credentials")
	}
	bound, err := r.BoundProjection(context.Background())
	if err != nil || bound.AccountID != 8 || bound.AccessTokenDigest != tokenDigest("token-b") {
		t.Fatal(bound, err)
	}
	if _, err := r.SwitchApply(context.Background(), bound, tokenDigest("token-a")); err != nil || r.Account() != 8 {
		t.Fatal(err)
	}
	if err := r.Refresh(context.Background()); err != nil {
		t.Fatal("refresh after the repair", err)
	}
}
