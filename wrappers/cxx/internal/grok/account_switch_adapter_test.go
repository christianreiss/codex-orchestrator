package grok

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/ipc"
	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

const switchTarget = 7002

func fastSwitchGate(t *testing.T) {
	t.Helper()
	settle, fresh, wait := switchIdleSettle, switchIdleFresh, switchNativeLockWait
	switchIdleSettle, switchIdleFresh, switchNativeLockWait = 0, time.Minute, 150*time.Millisecond
	t.Cleanup(func() { switchIdleSettle, switchIdleFresh, switchNativeLockWait = settle, fresh, wait })
}

// switchedLease is the commit answer for the target account.
func switchedLease(token string, generation int64) *accountpool.LeaseResponse {
	expires := time.Now().UTC().Add(time.Hour)
	bg := int64(2)
	return &accountpool.LeaseResponse{AccountID: switchTarget, AccountLabel: "second", Auth: projectedFixture(token, expires), VerificationState: "verified",
		CanonicalGeneration: generation, AccessTokenDigest: tokenDigest(token), AccessExpiresAt: expires.Format(time.RFC3339Nano), BindingGeneration: &bg}
}

func initializedFixture(t *testing.T) (*Runtime, *accountpool.Context) {
	t.Helper()
	r, pool := runtimeFixture(t)
	expires := time.Now().UTC().Add(time.Hour)
	lease := &accountpool.LeaseResponse{AccountID: pool.AccountID, Auth: projectedFixture("access-first", expires), VerificationState: "verified",
		CanonicalGeneration: 50, AccessTokenDigest: tokenDigest("access-first"), AccessExpiresAt: expires.Format(time.RFC3339Nano)}
	if err := r.Initialize(context.Background(), lease); err != nil {
		t.Fatal(err)
	}
	return r, pool
}

func TestSwitchAdapterAdvertisesLiveOnlyForAnEnabledLaunch(t *testing.T) {
	var zero *SwitchAdapter
	if modes := zero.SwitchModes(); len(modes) != 0 {
		t.Fatalf("disabled adapter advertises %v", modes)
	}
	stop := accountpool.StartSupervisor[string](context.Background(), &accountpool.Context{}, zero, nil)
	stop()
	r, pool := runtimeFixture(t)
	a := NewSwitchAdapter(r, nil, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	if got := a.SwitchModes(); len(got) != 1 || got[0] != accountpool.SwitchModeLive {
		t.Fatalf("modes = %v", got)
	}
	if len(pool.SwitchModes) != 1 || pool.SwitchModes[0] != accountpool.SwitchModeLive {
		t.Fatalf("lease does not advertise live: %v", pool.SwitchModes)
	}
	one, two := LaunchScopeID(r.Dir), LaunchScopeID(r.Dir+"-other")
	if len(one) != 64 || one == two || one != LaunchScopeID(r.Dir+"/") {
		t.Fatalf("launch scope ids %q %q", one, two)
	}
}

func TestWriteSwitchReplacesTheWholeCredentialUnderACompareAndSwap(t *testing.T) {
	r, _ := initializedFixture(t)
	digest, native, err := r.onDisk()
	if err != nil || digest != tokenDigest("access-first") || native != 7001 {
		t.Fatalf("on disk %q #%d %v", digest, native, err)
	}
	// A busy roster writes nothing.
	if _, ok, err := r.WriteSwitch(context.Background(), switchedLease("access-second", 3), digest, func() bool { return false }); ok || !errors.Is(err, accountpool.ErrTurnBusy) {
		t.Fatalf("busy write: ok=%v err=%v", ok, err)
	}
	// A token native fetched after the flush is a CAS miss, not an error.
	if current, ok, err := r.WriteSwitch(context.Background(), switchedLease("access-second", 3), "stale-digest", nil); ok || err != nil || current != digest {
		t.Fatalf("cas miss: %q ok=%v err=%v", current, ok, err)
	}
	// Refresh material never reaches the private home.
	bad := switchedLease("access-second", 3)
	var doc map[string]any
	_ = json.Unmarshal(bad.Auth, &doc)
	doc["grok_auth"].(map[string]any)[OfficialScope].(map[string]any)["refresh_token"] = "refresh-material"
	bad.Auth, _ = json.Marshal(doc)
	if _, ok, err := r.WriteSwitch(context.Background(), bad, digest, nil); ok || err == nil {
		t.Fatal("refresh token accepted")
	}
	before := time.Now().Add(-time.Second)
	// Generation 3 is below the first account's 50: another lineage, accepted.
	written, ok, err := r.WriteSwitch(context.Background(), switchedLease("access-second", 3), digest, func() bool { return true })
	if !ok || err != nil || written != tokenDigest("access-second") {
		t.Fatalf("write: %q ok=%v err=%v", written, ok, err)
	}
	raw, _ := os.ReadFile(r.AuthPath)
	if strings.Contains(string(raw), "refresh") || !strings.Contains(string(raw), "access-second") {
		t.Fatal("unexpected native store")
	}
	var store map[string]Credential
	if err := json.Unmarshal(raw, &store); err != nil {
		t.Fatal(err)
	}
	if created := store[OfficialScope].CreateTime; created.Before(before) {
		t.Fatalf("create_time not stamped at the write: %v", created)
	}
	if info, _ := os.Stat(r.AuthPath); info.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", info.Mode())
	}
	if r.nativeAccountID != switchTarget || len(r.issued) != 1 || r.issued[0].Generation != 3 || r.issued[0].Digest != tokenDigest("access-second") {
		t.Fatalf("issued lineage not reset: #%d %+v", r.nativeAccountID, r.issued)
	}
	issued, _ := os.ReadFile(r.Dir + "/issued.json")
	if !strings.Contains(string(issued), `"account_id":7002`) {
		t.Fatalf("issued.json names another account: %s", issued)
	}
}

func TestWriteSwitchNeverWaitsOnANativeRefresh(t *testing.T) {
	fastSwitchGate(t)
	r, _ := initializedFixture(t)
	digest, _, _ := r.onDisk()
	held, err := ipc.TryAcquireExclusivePath(r.AuthPath + ".lock")
	if err != nil {
		t.Fatal(err)
	}
	started := time.Now()
	_, ok, err := r.WriteSwitch(context.Background(), switchedLease("access-second", 3), digest, nil)
	if ok || !errors.Is(err, accountpool.ErrTurnBusy) || time.Since(started) > 2*time.Second {
		t.Fatalf("held native lock: ok=%v err=%v after %v", ok, err, time.Since(started))
	}
	_ = held.Release()
	if _, ok, err := r.WriteSwitch(context.Background(), switchedLease("access-second", 3), digest, nil); !ok || err != nil {
		t.Fatalf("released native lock: ok=%v err=%v", ok, err)
	}
}

func brokerToken(t *testing.T, socket string) int {
	t.Helper()
	client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", socket)
	}}}
	res, err := client.Post("http://broker/token", "application/json", strings.NewReader(`{"refresh":false}`))
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	return res.StatusCode
}

func TestBrokerServesNoTokenWhileTheBindingIsAheadOfTheDisk(t *testing.T) {
	r, pool := initializedFixture(t)
	expires := time.Now().UTC().Add(time.Hour)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		account, _ := pool.Binding()
		_ = json.NewEncoder(w).Encode(Projection{Auth: projectedFixture("access-served", expires), AccountID: account, VerificationState: "verified", CanonicalGeneration: 60, AccessTokenDigest: tokenDigest("access-served"), ExpiresAt: expires.Format(time.RFC3339Nano)})
	}))
	defer server.Close()
	client, err := orchestrator.New(orchestrator.Options{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = pool
	r.Client = client
	NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := r.StartAuthBroker(ctx); err != nil {
		t.Fatal(err)
	}
	if code := brokerToken(t, r.Socket); code != http.StatusOK {
		t.Fatalf("bound account on disk: %d", code)
	}
	if _, _, err := pool.ApplySwitch(&accountpool.LeaseResponse{AccountID: switchTarget}); err != nil {
		t.Fatal(err)
	}
	if code := brokerToken(t, r.Socket); code != http.StatusServiceUnavailable {
		t.Fatalf("committed switch not on disk yet: %d", code)
	}
}

// fakeSwitchServer answers heartbeat with a directive to the target and the
// commit with its projection; /auth serves the bound account's projection.
type fakeSwitchServer struct {
	mu      sync.Mutex
	commits int
	pool    *accountpool.Context
}

func (f *fakeSwitchServer) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	f.mu.Lock()
	defer f.mu.Unlock()
	switch req.URL.Path {
	case "/auth/sessions/heartbeat":
		gen := int64(1)
		account := int64(7001)
		directive := `{"account_id":7002,"account_label":"second","binding_generation":1,"reason":"quota","mode":"live","urgent":true}`
		if f.commits > 0 {
			gen, account, directive = 2, switchTarget, "null"
		}
		_, _ = w.Write([]byte(`{"account_id":` + jsonInt(account) + `,"binding_generation":` + jsonInt(gen) + `,"account_switch":` + directive + `}`))
	case "/auth/sessions/switch":
		f.commits++
		_ = json.NewEncoder(w).Encode(switchedLease("access-second", 3))
	case "/auth":
		account, _ := f.pool.Binding()
		lease := switchedLease("access-second", 3)
		_ = json.NewEncoder(w).Encode(Projection{Auth: lease.Auth, AccountID: account, VerificationState: "verified", CanonicalGeneration: 3, AccessTokenDigest: lease.AccessTokenDigest, ExpiresAt: lease.AccessExpiresAt})
	default:
		w.WriteHeader(http.StatusNotFound)
	}
}

func jsonInt(v int64) string { raw, _ := json.Marshal(v); return string(raw) }

func TestSupervisorSwitchesAGrokLaunchAtAnIdleLeaderBoundary(t *testing.T) {
	fastSwitchGate(t)
	r, pool := initializedFixture(t)
	fake := &fakeSwitchServer{pool: pool}
	server := httptest.NewServer(fake)
	defer server.Close()
	client, err := orchestrator.New(orchestrator.Options{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = pool
	r.Client = client
	var busy atomic.Bool
	busy.Store(true)
	var paused, resumed atomic.Int32
	a := NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return !busy.Load(), nil },
		func() { paused.Add(1) }, func() { resumed.Add(1) })
	done := make(chan [2]int64, 1)
	a.OnDone = func(previousID int64, _ string, res *accountpool.LeaseResponse, _ string) {
		done <- [2]int64{previousID, res.AccountID}
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go (&accountpool.Supervisor[string]{Pool: pool, Adapter: a, PollEvery: 50 * time.Millisecond, GateEvery: 20 * time.Millisecond, RetryEvery: 20 * time.Millisecond}).Run(ctx)
	time.Sleep(300 * time.Millisecond)
	fake.mu.Lock()
	commits := fake.commits
	fake.mu.Unlock()
	if commits != 0 {
		t.Fatal("committed while the leader roster was busy")
	}
	busy.Store(false)
	select {
	case got := <-done:
		if got != [2]int64{7001, switchTarget} {
			t.Fatalf("switch %v", got)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no switch at the idle boundary")
	}
	if account, _ := pool.Binding(); account != switchTarget {
		t.Fatalf("binding #%d", account)
	}
	if digest, native, _ := r.onDisk(); native != switchTarget || digest != tokenDigest("access-second") {
		t.Fatalf("disk #%d", native)
	}
	if paused.Load() == 0 || resumed.Load() != paused.Load() {
		t.Fatalf("sync paused %d resumed %d", paused.Load(), resumed.Load())
	}
	if a.RepairPending() {
		t.Fatal("repair left pending after a written switch")
	}
}

func TestRepairWritesTheBoundAccountWhenTheDiskFellBehind(t *testing.T) {
	fastSwitchGate(t)
	r, pool := initializedFixture(t)
	fake := &fakeSwitchServer{pool: pool, commits: 1}
	server := httptest.NewServer(fake)
	defer server.Close()
	client, err := orchestrator.New(orchestrator.Options{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = pool
	r.Client = client
	a := NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	// A commit whose write was given up on: the binding moved, the disk did not.
	if _, _, err := pool.ApplySwitch(switchedLease("access-second", 3)); err != nil {
		t.Fatal(err)
	}
	if !a.RepairPending() {
		t.Fatal("binding ahead of the disk is no repair")
	}
	flushed, err := a.Flush(context.Background(), false)
	if err != nil || flushed.Bound == nil || flushed.Bound.AccountID != switchTarget {
		t.Fatalf("flush %+v %v", flushed, err)
	}
	done := make(chan struct{}, 1)
	a.OnDone = func(int64, string, *accountpool.LeaseResponse, string) { done <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go (&accountpool.Supervisor[string]{Pool: pool, Adapter: a, PollEvery: 30 * time.Millisecond, GateEvery: 10 * time.Millisecond}).Run(ctx)
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("repair not written")
	}
	if _, native, _ := r.onDisk(); native != switchTarget || a.RepairPending() {
		t.Fatalf("disk #%d, repair %v", native, a.RepairPending())
	}
}

func TestIdleNeedsASettledLeaderRoster(t *testing.T) {
	r, _ := runtimeFixture(t)
	now := time.Unix(1000, 0)
	reads := 0
	idle := func(int) bool { return true }
	var fail error
	a := NewSwitchAdapter(r, nil, func(context.Context) (bool, error) { reads++; return idle(reads), fail }, nil, nil)
	a.now = func() time.Time { return now }
	slept := time.Duration(0)
	a.sleep = func(d time.Duration) { slept += d; now = now.Add(d) }
	// No settled observation: one wait of the settle time, then a second read.
	if !a.Idle() || slept != switchIdleSettle || reads != 2 {
		t.Fatalf("first call: slept %v, %d reads", slept, reads)
	}
	// Fresh and settled: no wait.
	now = now.Add(time.Second)
	if !a.Idle() || slept != switchIdleSettle {
		t.Fatalf("settled roster waited again: %v", slept)
	}
	// A turn starting during the settle wait is busy.
	now = now.Add(switchIdleFresh + time.Second)
	first := reads + 1
	idle = func(n int) bool { return n == first }
	if a.Idle() {
		t.Fatal("roster that turned busy during the settle reads idle")
	}
	idle = func(int) bool { return false }
	if a.Idle() || a.idleNow() {
		t.Fatal("working roster idle")
	}
	idle, fail = func(int) bool { return true }, errors.New("leader gone")
	if a.Idle() || a.idleNow() {
		t.Fatal("unreadable roster idle")
	}
	// The instantaneous check never waits.
	fail = nil
	before := slept
	if !a.idleNow() || slept != before {
		t.Fatal("idleNow waited or misread")
	}
}

// slowSwitchGate keeps a real settle time with supervisor intervals longer
// than the fresh window, as in production (gate 5 s, retry 15 s, poll 60 s
// against settle 4 s and fresh 10 s).
func slowSwitchGate(t *testing.T) {
	t.Helper()
	settle, fresh, wait := switchIdleSettle, switchIdleFresh, switchNativeLockWait
	switchIdleSettle, switchIdleFresh, switchNativeLockWait = 60*time.Millisecond, 150*time.Millisecond, 150*time.Millisecond
	t.Cleanup(func() { switchIdleSettle, switchIdleFresh, switchNativeLockWait = settle, fresh, wait })
}

// expiringSwitchServer answers the first commit with a projection whose
// token has no lifetime left, so the first finish cannot write; /auth then
// serves the bound account's usable projection.
type expiringSwitchServer struct {
	fakeSwitchServer
}

func (f *expiringSwitchServer) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.URL.Path == "/auth/sessions/switch" {
		f.mu.Lock()
		f.commits++
		f.mu.Unlock()
		lease := switchedLease("access-expiring", 3)
		expired := time.Now().UTC().Add(2 * time.Second)
		lease.Auth = projectedFixture("access-expiring", expired)
		lease.AccessExpiresAt = expired.Format(time.RFC3339Nano)
		_ = json.NewEncoder(w).Encode(lease)
		return
	}
	f.fakeSwitchServer.ServeHTTP(w, req)
}

func TestARetriedSwitchWriteLandsWithProductionCadence(t *testing.T) {
	slowSwitchGate(t)
	r, pool := initializedFixture(t)
	fake := &expiringSwitchServer{fakeSwitchServer{pool: pool}}
	server := httptest.NewServer(fake)
	defer server.Close()
	client, err := orchestrator.New(orchestrator.Options{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = pool
	r.Client = client
	a := NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	done := make(chan struct{}, 1)
	a.OnDone = func(int64, string, *accountpool.LeaseResponse, string) { done <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go (&accountpool.Supervisor[string]{Pool: pool, Adapter: a, PollEvery: 400 * time.Millisecond, GateEvery: 100 * time.Millisecond, RetryEvery: 400 * time.Millisecond}).Run(ctx)
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("a switch whose first write failed never landed")
	}
	if digest, native, _ := r.onDisk(); native != switchTarget || digest != tokenDigest("access-second") {
		t.Fatalf("disk #%d", native)
	}
}

func TestRepairLandsWithProductionCadence(t *testing.T) {
	slowSwitchGate(t)
	r, pool := initializedFixture(t)
	fake := &fakeSwitchServer{pool: pool, commits: 1}
	server := httptest.NewServer(fake)
	defer server.Close()
	client, err := orchestrator.New(orchestrator.Options{BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.Pool = pool
	r.Client = client
	a := NewSwitchAdapter(r, client, func(context.Context) (bool, error) { return true, nil }, nil, nil)
	if _, _, err := pool.ApplySwitch(switchedLease("access-second", 3)); err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{}, 1)
	a.OnDone = func(int64, string, *accountpool.LeaseResponse, string) { done <- struct{}{} }
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go (&accountpool.Supervisor[string]{Pool: pool, Adapter: a, PollEvery: 400 * time.Millisecond, GateEvery: 100 * time.Millisecond, RetryEvery: 400 * time.Millisecond}).Run(ctx)
	select {
	case <-done:
	case <-time.After(15 * time.Second):
		t.Fatal("repair never landed at the poll cadence")
	}
	if _, native, _ := r.onDisk(); native != switchTarget {
		t.Fatalf("disk #%d", native)
	}
}
