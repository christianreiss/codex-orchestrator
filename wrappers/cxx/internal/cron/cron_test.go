package cron

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/buildinfo"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/fleetconfig"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/maintenance"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/posix"
)

func stubCoordinator(t *testing.T) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	oldRefresh, oldSchedule, oldService, oldTick := refreshRunConfigs, reconcileRunSchedule, ensureAgentService, runEngineTick
	t.Cleanup(func() {
		refreshRunConfigs, reconcileRunSchedule, ensureAgentService, runEngineTick = oldRefresh, oldSchedule, oldService, oldTick
	})
	refreshRunConfigs = func(ctx context.Context, _ *config.Config, _ string, _ io.Writer) ([]*config.Config, []string, string, error) {
		deadline, ok := ctx.Deadline()
		if !ok || time.Until(deadline) > coordinatorTimout || time.Until(deadline) < coordinatorTimout-time.Minute {
			t.Errorf("authoritative config refresh did not receive coordinator deadline: %v", deadline)
		}
		return []*config.Config{{Engine: config.EngineCodex}, {Engine: config.EngineClaude}}, []string{config.EngineCodex, config.EngineClaude}, "/fixture/cxx", nil
	}
	reconcileRunSchedule = func(context.Context, string, bool) error { return nil }
	ensureAgentService = func(context.Context, string, io.Writer, io.Writer) error { return nil }
	runEngineTick = func(context.Context, string, []string, []string, io.Writer, io.Writer) error { return nil }
}

func TestCoordinatorContinuesAfterScheduleServiceAndFirstEngineFailures(t *testing.T) {
	stubCoordinator(t)
	var calls []string
	reconcileRunSchedule = func(context.Context, string, bool) error {
		calls = append(calls, "schedule")
		return errors.New("crontab unavailable")
	}
	ensureAgentService = func(context.Context, string, io.Writer, io.Writer) error {
		calls = append(calls, "service")
		return errors.New("service manager unavailable")
	}
	runEngineTick = func(_ context.Context, _ string, args, _ []string, _, _ io.Writer) error {
		calls = append(calls, args[0])
		if args[0] == config.EngineCodex {
			return errors.New("Codex download failed")
		}
		return nil
	}
	var warnings strings.Builder
	err := Run(context.Background(), nil, false, io.Discard, &warnings)
	for _, want := range []string{"crontab unavailable", "service manager unavailable", "Codex download failed"} {
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Fatalf("missing failure %q from %v", want, err)
		}
	}
	if !reflect.DeepEqual(calls, []string{"schedule", "service", "codex", "claude", "service"}) {
		t.Fatalf("maintenance did not continue or refresh updated worker: %q", calls)
	}
	if !strings.Contains(warnings.String(), "crontab unavailable") || !strings.Contains(warnings.String(), "service manager unavailable") {
		t.Fatalf("repair failures were hidden: %q", warnings.String())
	}
	if err := RunDue(context.Background(), nil, false, io.Discard, io.Discard); err != nil || len(calls) != 5 {
		t.Fatalf("failed coordinator was not throttled: calls=%q err=%v", calls, err)
	}
}

func TestCoordinatorDueCooldownAndBusyLeaseSkipExpensiveWork(t *testing.T) {
	stubCoordinator(t)
	refresh := refreshRunConfigs
	refreshCalls := 0
	refreshRunConfigs = func(ctx context.Context, cfg *config.Config, exe string, warnings io.Writer) ([]*config.Config, []string, string, error) {
		refreshCalls++
		return refresh(ctx, cfg, exe, warnings)
	}
	lease, err := maintenance.Begin(context.Background(), false)
	if err != nil {
		t.Fatal(err)
	}
	if err := RunDue(context.Background(), nil, false, io.Discard, io.Discard); err != nil || refreshCalls != 0 {
		t.Fatalf("busy coordinator performed work: calls=%d err=%v", refreshCalls, err)
	}
	if err := lease.Finish(nil); err != nil {
		t.Fatal(err)
	}
	if err := RunDue(context.Background(), nil, false, io.Discard, io.Discard); err != nil || refreshCalls != 0 {
		t.Fatalf("cooldown coordinator performed work: calls=%d err=%v", refreshCalls, err)
	}
	if err := Run(context.Background(), nil, false, io.Discard, io.Discard); err != nil || refreshCalls != 1 {
		t.Fatalf("explicit maintenance did not bypass cooldown: calls=%d err=%v", refreshCalls, err)
	}
}

func TestCoordinatorRefreshFailureDoesNotRunUnverifiedEngines(t *testing.T) {
	stubCoordinator(t)
	refreshRunConfigs = func(context.Context, *config.Config, string, io.Writer) ([]*config.Config, []string, string, error) {
		return nil, nil, "", errors.New("signature unavailable")
	}
	runEngineTick = func(context.Context, string, []string, []string, io.Writer, io.Writer) error {
		t.Error("engine ran despite unverified configuration")
		return nil
	}
	reconcileRunSchedule = func(context.Context, string, bool) error {
		t.Error("schedule was repaired without a trusted seed")
		return nil
	}
	ensureAgentService = func(context.Context, string, io.Writer, io.Writer) error {
		t.Error("service was repaired without a trusted seed")
		return nil
	}
	if err := Run(context.Background(), nil, false, io.Discard, io.Discard); err == nil || !strings.Contains(err.Error(), "signature unavailable") {
		t.Fatalf("uncertain configuration was accepted: %v", err)
	}
}

func TestCoordinatorOutageRepairsScheduleAndWorkerFromVerifiedSeedOnly(t *testing.T) {
	stubCoordinator(t)
	refreshRunConfigs = func(context.Context, *config.Config, string, io.Writer) ([]*config.Config, []string, string, error) {
		return nil, nil, "", errors.New("API unavailable")
	}
	var calls []string
	reconcileRunSchedule = func(context.Context, string, bool) error {
		calls = append(calls, "schedule")
		return nil
	}
	ensureAgentService = func(context.Context, string, io.Writer, io.Writer) error {
		calls = append(calls, "service")
		return nil
	}
	runEngineTick = func(context.Context, string, []string, []string, io.Writer, io.Writer) error {
		t.Error("local fallback authorized an engine update")
		return nil
	}
	seed := &config.Config{Engine: config.EngineClaude}
	if err := Run(context.Background(), seed, false, io.Discard, io.Discard); err == nil || !strings.Contains(err.Error(), "API unavailable") {
		t.Fatalf("outage was hidden after local repair: %v", err)
	}
	if !reflect.DeepEqual(calls, []string{"schedule", "service"}) {
		t.Fatalf("outage blocked local repair or started an engine: %q", calls)
	}
}

func TestMaintenanceRunsNightlyAtAStableHostSlot(t *testing.T) {
	seen := map[[2]int]bool{}
	for _, host := range []string{"", "alpha.example.com", "beta.example.com", "macbook.example.com"} {
		minute, hour := deterministicTime(host)
		if minute < 0 || minute > 59 || hour < 2 || hour > 4 {
			t.Fatalf("host %q slot %02d:%02d outside 02:00-04:59", host, hour, minute)
		}
		again, againHour := deterministicTime(host)
		if again != minute || againHour != hour {
			t.Fatal("host slot changed across probes")
		}
		if got, want := cronSchedule(minute, hour), fmt.Sprintf("%d %d * * *", minute, hour); got != want {
			t.Fatalf("schedule = %q, want one nightly run %q", got, want)
		}
		seen[[2]int{minute, hour}] = true
	}
	if len(seen) < 2 {
		t.Fatal("every host got the same nightly slot")
	}
}

func TestOnlyAutoUpdateHostsKeepAMaintenanceLine(t *testing.T) {
	host := config.Host{ID: 7, FQDN: "host.example.com"}
	normal := &config.Config{Engine: config.EngineCodex, Host: host}
	if nightlyMaintenance([]*config.Config{normal}) {
		t.Fatal("a normal host kept a maintenance cron line")
	}
	auto := &config.Config{Engine: config.EngineClaude, Host: host}
	auto.Wrapper.AutoUpdate = true
	if !nightlyMaintenance([]*config.Config{normal, auto}) {
		t.Fatal("an auto-update host lost its nightly line")
	}
	suspended := suspendedConfig(config.EngineClaude, host, config.EngineClaude)
	suspended.Wrapper.AutoUpdate = true
	if nightlyMaintenance([]*config.Config{suspended}) {
		t.Fatal("a suspended engine kept the host updating")
	}
}

// A normal (non-auto-update) host runs nothing on its own: reconciling its
// schedule removes the managed maintenance line and keeps every other entry
// (docs/host-runtime-policy.md, feedback b2b5267c).
func TestNormalHostScheduleReconcileRemovesTheManagedLine(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("exercises the non-root user crontab path")
	}
	dir := t.TempDir()
	store := filepath.Join(dir, "crontab.txt")
	isolateSystemCronPaths(t)
	// PATH holds only the fake crontab: no sudo, so the run stays on this
	// user's own (fake) crontab and never reaches the real spool.
	t.Setenv("PATH", dir)
	t.Setenv("SUDO_USER", "")
	t.Setenv("TMPDIR", dir) // the target lock lives in os.TempDir
	script := `#!/bin/sh
for last; do :; done
if [ "$last" = -l ]; then
  [ -f "` + store + `" ] || { echo 'no crontab for test' >&2; exit 1; }
  while IFS= read -r line; do printf '%s\n' "$line"; done < "` + store + `"
  exit 0
fi
: > "` + store + `"
while IFS= read -r line; do printf '%s\n' "$line" >> "` + store + `"; done
`
	if err := os.WriteFile(filepath.Join(dir, "crontab"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	before := "MAILTO=ops@example.com\n7 3 * * * /usr/bin/backup\n*/15 * * * * /opt/cxx cron run --due # " + Marker + "\n"
	if err := os.WriteFile(store, []byte(before), 0o600); err != nil {
		t.Fatal(err)
	}
	canonical := filepath.Join(dir, "cxx")
	if err := os.WriteFile(canonical, []byte("#!/bin/sh\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := reconcileSchedule(context.Background(), canonical, false); err != nil {
		t.Fatal(err)
	}
	after, err := os.ReadFile(store)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(after), Marker) || !strings.Contains(string(after), "MAILTO=ops@example.com") || !strings.Contains(string(after), "/usr/bin/backup") {
		t.Fatalf("normal host crontab after reconcile = %q", after)
	}
}

func TestScheduleReadFailureCannotReplaceExistingCrontab(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("PATH", dir)
	t.Setenv("SUDO_USER", "")
	if err := os.WriteFile(filepath.Join(dir, "crontab"), []byte("#!/bin/sh\necho 'permission denied reading crontab' >&2\nexit 1\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := installUserCron("/fixture/cxx", 1, 0); err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Fatalf("failed read was treated as an empty crontab: %v", err)
	}
}

func TestServiceRepairIsBoundedByCoordinatorCancellation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cxx")
	if err := os.WriteFile(path, []byte("#!/bin/sh\nsleep 60 &\nwait\n"), 0o700); err != nil {
		t.Fatal(err)
	}
	oldVersion := buildinfo.Version
	t.Cleanup(func() { buildinfo.Version = oldVersion })
	buildinfo.Version = "0.9.142" // A development build skips the repair entirely.
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	started := time.Now()
	if err := defaultEnsureAgentService(ctx, path, io.Discard, io.Discard); err == nil {
		t.Fatal("service repair ignored cancellation")
	}
	if elapsed := time.Since(started); elapsed > time.Second {
		t.Fatalf("service repair outlived coordinator cancellation: %s", elapsed)
	}
}

func TestCoordinatorInterruptCancelsChildTicksAndFinalizesState(t *testing.T) {
	if ready := os.Getenv("CXX_TEST_CRON_INTERRUPT_READY"); ready != "" {
		stubCoordinator(t)
		runEngineTick = func(ctx context.Context, _ string, _ []string, _ []string, _, _ io.Writer) error {
			if err := os.WriteFile(ready, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			<-ctx.Done()
			return ctx.Err()
		}
		if err := Run(context.Background(), nil, false, io.Discard, io.Discard); !errors.Is(err, context.Canceled) {
			t.Fatalf("interrupted maintenance result=%v", err)
		}
		raw, err := os.ReadFile(filepath.Join(os.Getenv("HOME"), ".cxx", "maintenance.json"))
		var state maintenance.State
		if err != nil || json.Unmarshal(raw, &state) != nil || state.Outcome != "failed" || state.FinishedAt.IsZero() {
			t.Fatalf("interrupted maintenance did not finalize retry state: outcome=%q err=%v", state.Outcome, err)
		}
		return
	}
	ready := filepath.Join(t.TempDir(), "ready")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestCoordinatorInterruptCancelsChildTicksAndFinalizesState$")
	cmd.Env = append(os.Environ(), "CXX_TEST_CRON_INTERRUPT_READY="+ready)
	var output strings.Builder
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	for {
		if _, err := os.Stat(ready); err == nil {
			break
		}
		if ctx.Err() != nil {
			_ = cmd.Wait()
			t.Fatal("coordinator never entered its child tick")
		}
		time.Sleep(time.Millisecond)
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		t.Fatal(err)
	}
	if err := cmd.Wait(); err != nil {
		t.Fatalf("interrupt bypassed coordinator cleanup: %v: %s", err, output.String())
	}
}

func TestStripManagedMigratesAllWrapperMarkers(t *testing.T) {
	body := strings.Join([]string{
		"MAILTO=ops@example.com",
		"1 1 * * * /usr/bin/cdx --cron run # cdx-managed-cron",
		"2 2 * * * /usr/bin/clx --cron run # clx-managed-cron",
		"3 3 * * * /usr/bin/cxx cron run # cxx-managed-cron",
	}, "\n")
	got, changed := stripManagedBody(body)
	if !changed || got != "MAILTO=ops@example.com\n" {
		t.Fatalf("stripManagedBody=%q changed=%v", got, changed)
	}
}

func TestFirstRunScheduleCollapseProducesOneSharedEntry(t *testing.T) {
	legacy := "1 1 * * * cdx --cron run # cdx-managed-cron\n2 2 * * * clx --cron run # clx-managed-cron\n"
	stripped, _ := stripManagedBody(legacy)
	body := strings.TrimRight(stripped, "\n") + "\n" + buildCronLine(3, 1, "/usr/local/bin/cxx", "/tmp/cxx.log", nil)
	if strings.Count(body, Marker) != 1 || strings.Contains(body, "cdx-managed-cron") || strings.Contains(body, "clx-managed-cron") {
		t.Fatalf("collapsed schedule=%q", body)
	}
}

func TestStripManagedBodyPreservesUnrelatedBytesAndMatchesMarkerSuffix(t *testing.T) {
	body := "# docs mention # cdx-managed-cron in prose\n\n" +
		"1 1 * * * cdx --cron # cdx-managed-cron  \n" +
		"MAILTO=ops@example.com"
	got, changed := stripManagedBody(body)
	if !changed {
		t.Fatal("managed line was not removed")
	}
	want := "# docs mention # cdx-managed-cron in prose\n\nMAILTO=ops@example.com"
	if got != want {
		t.Fatalf("body=%q want=%q", got, want)
	}
}

func TestCanWriteBinaryDoesNotOpenExecutingStyleFileForWrite(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "cxx")
	if err := os.WriteFile(path, []byte("executable"), 0o755); err != nil {
		t.Fatal(err)
	}
	if !canWriteBinary(path) {
		t.Fatal("user-owned executable should use user cron")
	}
}

func TestBuildCronLineUsesCanonicalCommandAndMarker(t *testing.T) {
	got := buildCronLine(17, 2, "/opt/cxx bin/cxx", "/tmp/cxx cron.log", nil)
	for _, want := range []string{"17 2 * * *", "'/opt/cxx bin/cxx' cron run --due", "# cxx-managed-cron"} {
		if !strings.Contains(got, want) {
			t.Fatalf("line=%q missing %q", got, want)
		}
	}
}

func TestSetEnvReplacesWithoutDuplicating(t *testing.T) {
	got := setEnv([]string{"A=1", EngineOnlyEnv + "=0"}, EngineOnlyEnv, "1")
	if strings.Join(got, ",") != "A=1,"+EngineOnlyEnv+"=1" {
		t.Fatalf("env=%q", got)
	}
}

func TestBackgroundWorkerRequiredForBothEnginesWithoutAgentMessaging(t *testing.T) {
	tests := []struct {
		name    string
		configs []*config.Config
		want    bool
	}{
		{name: "none"},
		{name: "codex auth watcher", configs: []*config.Config{{Engine: config.EngineCodex}}, want: true},
		{name: "claude auth watcher", configs: []*config.Config{{Engine: config.EngineClaude}}, want: true},
		{
			name: "codex messaging relay",
			configs: []*config.Config{{
				Engine:         config.EngineCodex,
				AgentMessaging: config.AgentMessaging{Enabled: true},
			}},
			want: true,
		},
	}
	for _, testCase := range tests {
		t.Run(testCase.name, func(t *testing.T) {
			if got := backgroundWorkerRequired(testCase.configs); got != testCase.want {
				t.Fatalf("backgroundWorkerRequired() = %v, want %v", got, testCase.want)
			}
		})
	}
}

func TestAuthoritativeDualToSingleRemovesOnlyDisabledEngineState(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, alias := range []string{"cdx", "clx"} {
		if err := os.Symlink("cxx", filepath.Join(dir, alias)); err != nil {
			t.Fatal(err)
		}
	}
	host := config.Host{ID: 7, FQDN: "host.example.com"}
	seed := &config.Config{Engine: config.EngineClaude, Host: host}
	codexCfg := &config.Config{Engine: config.EngineCodex, Host: host}

	oldFetch, oldPersist, oldRemove := fetchAuthoritative, persistAuthoritative, removeEngineConfig
	var persisted, removed []string
	fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
		if engine == config.EngineClaude {
			return nil, fleetconfig.ErrEngineDisabled
		}
		return &fleetconfig.Fetched{Config: codexCfg}, nil
	}
	persistAuthoritative = func(_ context.Context, item *fleetconfig.Fetched) error {
		persisted = append(persisted, item.Config.Engine)
		return nil
	}
	removeEngineConfig = func(_ context.Context, engine string) error {
		removed = append(removed, engine)
		return nil
	}
	t.Cleanup(func() {
		fetchAuthoritative, persistAuthoritative, removeEngineConfig = oldFetch, oldPersist, oldRemove
	})

	_, engines, canonical, err := refreshAuthoritative(context.Background(), seed, cxx, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if canonical != cxx || !reflect.DeepEqual(engines, []string{config.EngineCodex}) {
		t.Fatalf("canonical=%q engines=%q", canonical, engines)
	}
	if !reflect.DeepEqual(persisted, []string{config.EngineCodex}) || !reflect.DeepEqual(removed, []string{config.EngineClaude}) {
		t.Fatalf("persisted=%q removed=%q", persisted, removed)
	}
	if _, err := os.Lstat(filepath.Join(dir, "clx")); !os.IsNotExist(err) {
		t.Fatalf("disabled clx alias remains: %v", err)
	}
	if target, err := os.Readlink(filepath.Join(dir, "cdx")); err != nil || target != "cxx" {
		t.Fatalf("enabled cdx target=%q err=%v", target, err)
	}
}

func TestAuthoritativeProbeFailurePreservesDualLayout(t *testing.T) {
	dir := t.TempDir()
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, alias := range []string{"cdx", "clx"} {
		if err := os.Symlink("cxx", filepath.Join(dir, alias)); err != nil {
			t.Fatal(err)
		}
	}
	seed := &config.Config{Engine: config.EngineCodex, Host: config.Host{ID: 7, FQDN: "host.example.com"}}
	oldFetch := fetchAuthoritative
	fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
		if engine == config.EngineCodex {
			return &fleetconfig.Fetched{Config: seed}, nil
		}
		return nil, errors.New("network down")
	}
	t.Cleanup(func() { fetchAuthoritative = oldFetch })
	if _, _, _, err := refreshAuthoritative(context.Background(), seed, cxx, io.Discard); err == nil {
		t.Fatal("network uncertainty accepted")
	}
	for _, alias := range []string{"cdx", "clx"} {
		if target, err := os.Readlink(filepath.Join(dir, alias)); err != nil || target != "cxx" {
			t.Fatalf("%s changed: target=%q err=%v", alias, target, err)
		}
	}
}

func TestAuthoritativeEmptyFetchFailsClosed(t *testing.T) {
	dir := t.TempDir()
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	seed := &config.Config{Engine: config.EngineCodex, Host: config.Host{ID: 7, FQDN: "host.example.com"}}
	oldFetch := fetchAuthoritative
	fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
		if engine == config.EngineCodex {
			return nil, nil
		}
		return nil, fleetconfig.ErrEngineDisabled
	}
	t.Cleanup(func() { fetchAuthoritative = oldFetch })
	if _, _, _, err := refreshAuthoritative(context.Background(), seed, cxx, io.Discard); err == nil || !strings.Contains(err.Error(), "empty config") {
		t.Fatalf("empty authoritative result accepted: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(dir, "cdx")); !os.IsNotExist(err) {
		t.Fatalf("alias created after empty result: %v", err)
	}
}

func TestAuthoritativeBothDisabledCleansUpBothAliases(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, alias := range []string{"cdx", "clx"} {
		if err := os.Symlink("cxx", filepath.Join(dir, alias)); err != nil {
			t.Fatal(err)
		}
	}
	seed := &config.Config{Engine: config.EngineCodex, Host: config.Host{ID: 7, FQDN: "host.example.com"}}

	oldFetch, oldRemove := fetchAuthoritative, removeEngineConfig
	var removed []string
	fetchAuthoritative = func(_ context.Context, _ *config.Config, _ string) (*fleetconfig.Fetched, error) {
		return nil, fleetconfig.ErrEngineDisabled
	}
	removeEngineConfig = func(_ context.Context, engine string) error {
		removed = append(removed, engine)
		return nil
	}
	t.Cleanup(func() { fetchAuthoritative, removeEngineConfig = oldFetch, oldRemove })

	_, engines, canonical, err := refreshAuthoritative(context.Background(), seed, cxx, io.Discard)
	if err != nil {
		t.Fatalf("both engines disabled should clean up rather than fail closed: %v", err)
	}
	if canonical != cxx || len(engines) != 0 {
		t.Fatalf("canonical=%q engines=%q", canonical, engines)
	}
	sort.Strings(removed)
	if !reflect.DeepEqual(removed, []string{config.EngineClaude, config.EngineCodex}) {
		t.Fatalf("removed=%q", removed)
	}
	for _, alias := range []string{"cdx", "clx"} {
		if _, err := os.Lstat(filepath.Join(dir, alias)); !os.IsNotExist(err) {
			t.Fatalf("disabled %s alias remains: %v", alias, err)
		}
	}
}

func TestAuthoritativeDisabledCleanupFailureDoesNotBlockEnabledEngine(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	host := config.Host{ID: 7, FQDN: "host.example.com"}
	seed := &config.Config{Engine: config.EngineClaude, Host: host}
	codexCfg := &config.Config{Engine: config.EngineCodex, Host: host}

	oldFetch, oldPersist, oldRemove := fetchAuthoritative, persistAuthoritative, removeEngineConfig
	fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
		if engine == config.EngineClaude {
			return nil, fleetconfig.ErrEngineDisabled
		}
		return &fleetconfig.Fetched{Config: codexCfg}, nil
	}
	persistAuthoritative = func(_ context.Context, _ *fleetconfig.Fetched) error { return nil }
	removeEngineConfig = func(_ context.Context, _ string) error { return errors.New("disk full") }
	t.Cleanup(func() {
		fetchAuthoritative, persistAuthoritative, removeEngineConfig = oldFetch, oldPersist, oldRemove
	})

	var warnings strings.Builder
	_, engines, canonical, err := refreshAuthoritative(context.Background(), seed, cxx, &warnings)
	if err != nil {
		t.Fatalf("disabled-engine cleanup failure must not block the enabled engine: %v", err)
	}
	if canonical != cxx || !reflect.DeepEqual(engines, []string{config.EngineCodex}) {
		t.Fatalf("canonical=%q engines=%q", canonical, engines)
	}
	if target, err := os.Readlink(filepath.Join(dir, "cdx")); err != nil || target != "cxx" {
		t.Fatalf("enabled cdx target=%q err=%v", target, err)
	}
	if !strings.Contains(warnings.String(), "disk full") {
		t.Fatalf("cleanup failure was not surfaced as a warning: %q", warnings.String())
	}
}

func TestRunEnabledTicksContinuesAfterFirstFailureAndRunsEachOnce(t *testing.T) {
	old := runEngineTick
	originalFailure := errors.New("codex failed")
	var calls []string
	runEngineTick = func(_ context.Context, _ string, args, env []string, _, _ io.Writer) error {
		calls = append(calls, args[0])
		joined := strings.Join(env, "\n")
		if !strings.Contains(joined, EngineOnlyEnv+"=1") || !strings.Contains(joined, CoordinatedEnv+"=1") {
			t.Fatalf("coordinator env missing: %q", env)
		}
		if args[0] == config.EngineCodex {
			return originalFailure
		}
		return nil
	}
	t.Cleanup(func() { runEngineTick = old })
	err := runEnabledTicks(context.Background(), "/tmp/cxx", []string{config.EngineCodex, config.EngineClaude}, false, io.Discard, io.Discard)
	if !errors.Is(err, originalFailure) || !strings.Contains(err.Error(), "Codex maintenance did not finish") {
		t.Fatalf("error=%v", err)
	}
	if !reflect.DeepEqual(calls, []string{config.EngineCodex, config.EngineClaude}) {
		t.Fatalf("calls=%q", calls)
	}
}

func TestSystemCronBodyPinsQuotedOverridesAndInstallUser(t *testing.T) {
	body := buildSystemCronBody("/opt/cxx bin/cxx", "/home/a b/cdx.json", "/home/a b/clx.json", "/home/a b/.cxx/cron.log", "alice", "/home/a b", "/srv/account b", 7, 3)
	for _, want := range []string{
		"HOME='/home/a b'",
		"CDX_CONFIG_PATH='/home/a b/cdx.json'",
		"CLX_CONFIG_PATH='/home/a b/clx.json'",
		"CGX_CONFIG_PATH='/home/a b/cgx.json'",
		"7 3 * * * alice CODEX_HOME='/srv/account b' GROK_HOME='/home/a b/.grok' KIMI_CODE_HOME='/home/a b/.kimi-code' '/opt/cxx bin/cxx' cron run --due",
	} {
		if !strings.Contains(body, want) {
			t.Fatalf("body missing %q:\n%s", want, body)
		}
	}
}

func TestSystemCronBodyEscapesPercentInCommandPaths(t *testing.T) {
	body := buildSystemCronBody("/opt/50% cxx/cxx", "/home/a/cdx.json", "/home/a/clx.json", "/home/a/50% cron.log", "alice", "/home/a", "/srv/codex", 7, 3)
	if strings.Count(body, `\%`) != 2 {
		t.Fatalf("command percents were not escaped:\n%s", body)
	}
	if !strings.Contains(body, Marker) {
		t.Fatalf("system marker missing:\n%s", body)
	}
}

func TestResolveCronConfigPathsPreservesOverridesAndInfersPeer(t *testing.T) {
	t.Setenv("CDX_CONFIG_PATH", "/srv/cxx config/cdx.json")
	t.Setenv("CLX_CONFIG_PATH", "")
	cdx, clx, err := resolveCronConfigPaths("/home/alice")
	if err != nil {
		t.Fatal(err)
	}
	if cdx != "/srv/cxx config/cdx.json" || clx != "/srv/cxx config/clx.json" {
		t.Fatalf("cdx=%q clx=%q", cdx, clx)
	}
}

func TestCronCodexHomePinsAbsoluteEffectiveStore(t *testing.T) {
	for _, configured := range []string{"", "  relative account  ", "/srv/isolated account"} {
		t.Run(configured, func(t *testing.T) {
			t.Setenv("CODEX_HOME", configured)
			t.Setenv("HOME", "/different/service/home")
			got, err := resolveCronCodexHome("/install/user")
			if err != nil {
				t.Fatal(err)
			}
			want := strings.TrimSpace(configured)
			if want == "" {
				want = "/install/user/.codex"
			}
			want, err = filepath.Abs(want)
			if err != nil || got != want {
				t.Fatalf("resolved home=%q, want %q, err=%v", got, want, err)
			}
		})
	}
	t.Setenv("CODEX_HOME", "/safe\n* * * * * unwanted-command")
	if _, err := resolveCronCodexHome("/install/user"); err == nil {
		t.Fatal("line-breaking credential path accepted into cron")
	}
	t.Setenv("CDX_CONFIG_PATH", "/safe\n* * * * * unwanted-command")
	t.Setenv("CLX_CONFIG_PATH", "")
	if _, _, err := resolveCronConfigPaths("/install/user"); err == nil {
		t.Fatal("line-breaking config path accepted into cron")
	}
}

func TestCronCommandsPreserveCredentialStoreWithoutShellExpansion(t *testing.T) {
	for _, mode := range []string{"user", "system"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			bin := filepath.Join(dir, "cxx fixture")
			logPath := filepath.Join(dir, "cron.log")
			if err := os.WriteFile(bin, []byte("#!/bin/sh\nprintf '%s\\n' \"$CODEX_HOME\" \"$CDX_CONFIG_PATH\" \"$CLX_CONFIG_PATH\"\n"), 0o700); err != nil {
				t.Fatal(err)
			}
			// These are literal directory names, never shell command fragments.
			environment := map[string]string{
				"CODEX_HOME":      filepath.Join(dir, "account ' \" & $(false) `false` 50%"),
				"CDX_CONFIG_PATH": filepath.Join(dir, "codex ' \" $(false) 25%.json"),
				"CLX_CONFIG_PATH": filepath.Join(dir, "claude ' \" `false` 75%.json"),
			}
			var command string
			if mode == "user" {
				line := buildCronLine(7, 3, bin, logPath, environment)
				command = strings.SplitN(line, " ", 6)[5]
			} else {
				body := buildSystemCronBody(bin, "/codex.json", "/claude.json", logPath, "alice", dir, environment["CODEX_HOME"], 7, 3)
				lines := strings.Split(strings.TrimSpace(body), "\n")
				command = strings.SplitN(lines[len(lines)-1], " ", 7)[6]
			}
			// The cron daemon unescapes percent before passing the command to sh.
			command = strings.ReplaceAll(command, `\%`, "%")
			cmd := exec.Command("/bin/sh", "-c", command)
			cmd.Env = []string{"PATH=/usr/bin:/bin", "CODEX_HOME=/wrong-account", "CDX_CONFIG_PATH=/wrong-codex.json", "CLX_CONFIG_PATH=/wrong-claude.json"}
			if mode == "system" {
				// System cron supplies the existing config variables from its
				// environment rows; user cron must override all three itself.
				cmd.Env = setEnv(cmd.Env, "CDX_CONFIG_PATH", environment["CDX_CONFIG_PATH"])
				cmd.Env = setEnv(cmd.Env, "CLX_CONFIG_PATH", environment["CLX_CONFIG_PATH"])
			}
			if raw, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("execute cron command: %v, %s", err, raw)
			}
			raw, err := os.ReadFile(logPath)
			if err != nil {
				t.Fatal(err)
			}
			want := environment["CODEX_HOME"] + "\n" + environment["CDX_CONFIG_PATH"] + "\n" + environment["CLX_CONFIG_PATH"] + "\n"
			if string(raw) != want {
				t.Fatalf("scheduled environment=%q, want %q", raw, want)
			}
		})
	}
}

func TestDirectRootStyleCronWriteIsAtomicWithoutSudo(t *testing.T) {
	path := filepath.Join(t.TempDir(), "cxx-managed")
	if err := os.WriteFile(path, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	old := runCronSudo
	runCronSudo = func(...string) ([]byte, error) { return nil, syscall.EPERM }
	t.Cleanup(func() { runCronSudo = old })
	if err := writeManagedFileAtomic(path, []byte("new\n"), false); err != nil {
		t.Fatal(err)
	}
	if got, _ := os.ReadFile(path); string(got) != "new\n" {
		t.Fatalf("body=%q", got)
	}
}

func TestPrivilegedCronWriteStagesAndMovesWithoutTee(t *testing.T) {
	old := runCronSudo
	var calls [][]string
	runCronSudo = func(args ...string) ([]byte, error) {
		calls = append(calls, append([]string(nil), args...))
		return nil, nil
	}
	t.Cleanup(func() { runCronSudo = old })
	path := filepath.Join(t.TempDir(), "cxx-managed")
	if err := writeManagedFileAtomic(path, []byte("body"), true); err != nil {
		t.Fatal(err)
	}
	if len(calls) < 2 || calls[0][0] != "install" || calls[1][0] != "mv" {
		t.Fatalf("calls=%q", calls)
	}
	for _, call := range calls {
		if call[0] == "tee" {
			t.Fatalf("non-atomic tee used: %q", calls)
		}
	}
}

func TestEnsureCronLogCreatesReadableFile(t *testing.T) {
	home := t.TempDir()
	logFile := filepath.Join(home, ".cxx", "cron.log")
	if err := ensureCronLog(logFile, home); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(logFile)
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o644 {
		t.Fatalf("log mode=%#o", got)
	}
}

func TestSystemScheduleCleanupFailureRollsBackNewSharedEntry(t *testing.T) {
	oldInstall, oldReconcile := installSystemSchedule, reconcileUserSchedules
	oldLegacy, oldRemove := removeLegacySchedules, removeSystemSchedule
	var calls []string
	installSystemSchedule = func(string, int, int) error { calls = append(calls, "install"); return nil }
	reconcileUserSchedules = func(string) (userCrontabRollback, error) {
		calls = append(calls, "reconcile-users")
		return nil, errors.New("user cleanup failed")
	}
	removeLegacySchedules = func() error { calls = append(calls, "remove-legacy"); return nil }
	removeSystemSchedule = func(path string) error { calls = append(calls, "rollback:"+path); return nil }
	t.Cleanup(func() {
		installSystemSchedule, reconcileUserSchedules = oldInstall, oldReconcile
		removeLegacySchedules, removeSystemSchedule = oldLegacy, oldRemove
	})
	if err := reconcileSystemSchedule("/usr/local/bin/cxx", 1, 2); err == nil {
		t.Fatal("cleanup failure hidden")
	}
	want := []string{"install", "reconcile-users", "rollback:" + systemCronPath}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls=%q want=%q", calls, want)
	}
}

func TestSystemLegacyCleanupFailureRestoresUsersBeforeSharedRollback(t *testing.T) {
	oldInstall, oldReconcile := installSystemSchedule, reconcileUserSchedules
	oldLegacy, oldRemove := removeLegacySchedules, removeSystemSchedule
	var calls []string
	installSystemSchedule = func(string, int, int) error { calls = append(calls, "install"); return nil }
	reconcileUserSchedules = func(string) (userCrontabRollback, error) {
		calls = append(calls, "reconcile-users")
		return func() error { calls = append(calls, "restore-users"); return nil }, nil
	}
	removeLegacySchedules = func() error { calls = append(calls, "remove-legacy"); return errors.New("legacy cleanup failed") }
	removeSystemSchedule = func(path string) error { calls = append(calls, "rollback:"+path); return nil }
	t.Cleanup(func() {
		installSystemSchedule, reconcileUserSchedules = oldInstall, oldReconcile
		removeLegacySchedules, removeSystemSchedule = oldLegacy, oldRemove
	})
	if err := reconcileSystemSchedule("/usr/local/bin/cxx", 1, 2); err == nil {
		t.Fatal("legacy cleanup failure hidden")
	}
	want := []string{"install", "reconcile-users", "remove-legacy", "restore-users", "rollback:" + systemCronPath}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls=%q want=%q", calls, want)
	}
}

func TestDiscoverCrontabOwnersIncludesOtherUserOnDirectRootSchedule(t *testing.T) {
	spool := t.TempDir()
	for _, name := range []string{"root", "chris"} {
		if err := os.WriteFile(filepath.Join(spool, name), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	oldDirs := userCrontabSpoolDirs
	oldLookup, oldCurrent, oldIdentity := lookupCrontabUser, currentCrontabUser, resolveCronIdentity
	userCrontabSpoolDirs = []string{spool}
	lookupCrontabUser = func(name string) (*user.User, error) {
		// Simulate a static binary on an NSS/SSSD host: root is local, while
		// chris owns a real protected spool file but is absent from /etc/passwd.
		if name != "root" {
			return nil, user.UnknownUserError(name)
		}
		return &user.User{Username: name, HomeDir: "/home/" + name}, nil
	}
	currentCrontabUser = func() (*user.User, error) { return &user.User{Username: "root"}, nil }
	resolveCronIdentity = func() (systemCronIdentity, error) {
		return systemCronIdentity{userName: "root", home: "/root"}, nil
	}
	t.Cleanup(func() {
		userCrontabSpoolDirs = oldDirs
		lookupCrontabUser, currentCrontabUser, resolveCronIdentity = oldLookup, oldCurrent, oldIdentity
	})

	owners, err := discoverManagedCrontabOwners()
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"chris", "root"}; !reflect.DeepEqual(owners, want) {
		t.Fatalf("owners=%q want=%q", owners, want)
	}
}

func TestValidCrontabOwnerNameRejectsOptionAndHiddenEntries(t *testing.T) {
	for _, candidate := range []string{"", "-root", ".placeholder", "bad/name", "bad name", "bad\nname"} {
		if validCrontabOwnerName(candidate) {
			t.Fatalf("unsafe spool owner accepted: %q", candidate)
		}
	}
	for _, candidate := range []string{"root", "chris", "user@example.com", "domain\\user"} {
		if !validCrontabOwnerName(candidate) {
			t.Fatalf("valid spool owner rejected: %q", candidate)
		}
	}
}

func TestReconcileManagedUserCrontabsRemovesOtherUserMarkerAndCanRollback(t *testing.T) {
	oldDiscover, oldRead, oldWrite := discoverCrontabOwners, readUserCrontab, writeUserCrontab
	bodies := map[string]string{
		"chris": "37 2 * * * /usr/local/bin/cdx --cron # cdx-managed-cron\n",
		"root":  "# Puppet Name: puppet\n45 * * * * /usr/local/sbin/runPuppet.sh\n",
	}
	discoverCrontabOwners = func() ([]string, error) { return []string{"chris", "root"}, nil }
	readUserCrontab = func(name string) (string, error) { return bodies[name], nil }
	var writes []string
	writeUserCrontab = func(name, body string) error {
		writes = append(writes, name+":"+body)
		bodies[name] = body
		return nil
	}
	t.Cleanup(func() {
		discoverCrontabOwners, readUserCrontab, writeUserCrontab = oldDiscover, oldRead, oldWrite
	})

	rollback, err := reconcileManagedUserCrontabs("/usr/local/bin/cxx")
	if err != nil {
		t.Fatal(err)
	}
	if bodies["chris"] != "" {
		t.Fatalf("stale other-user entry remains: %q", bodies["chris"])
	}
	if len(writes) != 1 || !strings.HasPrefix(writes[0], "chris:") {
		t.Fatalf("unexpected writes=%q", writes)
	}
	if err := rollback(); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(bodies["chris"], "# cdx-managed-cron") {
		t.Fatalf("rollback did not restore chris: %q", bodies["chris"])
	}
}

func TestReconcileManagedUserCrontabsRestoresEarlierWritesOnPartialFailure(t *testing.T) {
	oldDiscover, oldRead, oldWrite := discoverCrontabOwners, readUserCrontab, writeUserCrontab
	original := map[string]string{
		"alice": "A\n1 1 * * * cdx --cron # cdx-managed-cron\n",
		"bob":   "B\n2 2 * * * clx --cron # clx-managed-cron\n",
	}
	bodies := map[string]string{"alice": original["alice"], "bob": original["bob"]}
	discoverCrontabOwners = func() ([]string, error) { return []string{"alice", "bob"}, nil }
	readUserCrontab = func(name string) (string, error) { return bodies[name], nil }
	writeUserCrontab = func(name, body string) error {
		if name == "bob" && body == "B\n" {
			return errors.New("write failed")
		}
		bodies[name] = body
		return nil
	}
	t.Cleanup(func() {
		discoverCrontabOwners, readUserCrontab, writeUserCrontab = oldDiscover, oldRead, oldWrite
	})

	if _, err := reconcileManagedUserCrontabs("/usr/local/bin/cxx"); err == nil {
		t.Fatal("partial write failure hidden")
	}
	if !reflect.DeepEqual(bodies, original) {
		t.Fatalf("bodies=%q want restored=%q", bodies, original)
	}
}

// isolateSystemCronPaths points the host-wide schedule paths at a temporary
// directory, so a test neither reads nor removes the host's real /etc/cron.d
// entries (feedback f60995e2: a real cxx-managed file whose cron user was the
// test user made the normal-host reconcile try, and fail, to remove it).
func isolateSystemCronPaths(t *testing.T) {
	t.Helper()
	dir := t.TempDir()
	oldSystem, oldLegacy := systemCronPath, legacySystemPaths
	t.Cleanup(func() { systemCronPath, legacySystemPaths = oldSystem, oldLegacy })
	systemCronPath = filepath.Join(dir, "cxx-managed")
	legacySystemPaths = []string{filepath.Join(dir, "cdx-managed"), filepath.Join(dir, "clx-managed")}
}

func TestPrivilegedRemoveRestoresUsersWhenSystemCleanupFails(t *testing.T) {
	isolateSystemCronPaths(t)
	oldReconcile, oldRemove := reconcileUserSchedules, removeSystemSchedule
	var calls []string
	reconcileUserSchedules = func(string) (userCrontabRollback, error) {
		calls = append(calls, "reconcile-users")
		return func() error { calls = append(calls, "restore-users"); return nil }, nil
	}
	removeSystemSchedule = func(path string) error {
		calls = append(calls, "remove:"+path)
		if path == legacySystemPaths[0] {
			return errors.New("remove failed")
		}
		return nil
	}
	t.Cleanup(func() {
		reconcileUserSchedules, removeSystemSchedule = oldReconcile, oldRemove
	})

	if err := removeSchedulesLocked("/usr/local/bin/cxx", true); err == nil {
		t.Fatal("system cleanup failure hidden")
	}
	want := []string{
		"reconcile-users",
		"remove:" + systemCronPath,
		"remove:" + legacySystemPaths[0],
		"remove:" + legacySystemPaths[1],
		"restore-users",
	}
	if !reflect.DeepEqual(calls, want) {
		t.Fatalf("calls=%q want=%q", calls, want)
	}
}

func TestSudoInvocationTargetsInstallUsersCrontab(t *testing.T) {
	if got, want := crontabArgsFor(0, "alice", "-l"), []string{"-u", "alice", "-l"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("args=%q want=%q", got, want)
	}
	if got, want := crontabArgsFor(0, "alice", "-"), []string{"-u", "alice", "-"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("args=%q want=%q", got, want)
	}
	if got, want := crontabArgsFor(1000, "alice", "-l"), []string{"-l"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("non-root args=%q want=%q", got, want)
	}
	if name, got := crontabCommandSpecFor(0, "chris", "-l"); name != "crontab" || !reflect.DeepEqual(got, []string{"-u", "chris", "-l"}) {
		t.Fatalf("root cross-user command=%q %q", name, got)
	}
	if name, got := crontabCommandSpecFor(1000, "chris", "-"); name != "sudo" || !reflect.DeepEqual(got, []string{"-n", "crontab", "-u", "chris", "-"}) {
		t.Fatalf("sudo cross-user command=%q %q", name, got)
	}
}

func writeCronSeedFixture(t *testing.T, path string, engine string, expiresAt time.Time, priv ed25519.PrivateKey) {
	t.Helper()
	cfg := &config.Config{
		SchemaVersion: config.SchemaVersion,
		Engine:        engine,
		Orchestrator: config.Orchestrator{
			BaseURL: "https://orchestrator.example.com",
			APIKey:  "seed-api-key-" + engine,
		},
		Host: config.Host{ID: 7, FQDN: "host.example.com"},
		Wrapper: config.Wrapper{
			Version:      "0.7.0",
			BinaryURL:    "https://orchestrator.example.com/cxx",
			BinarySHA256: strings.Repeat("a", 64),
		},
	}
	stamp := expiresAt.UTC().Format(time.RFC3339)
	cfg.ExpiresAt = &stamp
	payload, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, payload))
	if err := os.WriteFile(path+".sig", []byte(sig), 0o600); err != nil {
		t.Fatal(err)
	}
}

func cronSeedPaths(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	codexPath := filepath.Join(dir, "cdx.json")
	claudePath := filepath.Join(dir, "clx.json")
	t.Setenv("CDX_CONFIG_PATH", codexPath)
	t.Setenv("CLX_CONFIG_PATH", claudePath)
	return codexPath, claudePath
}

// The self-heal that replaces an expired config needs a seed, and on a host
// whose only config has expired that seed is the expired config itself. It is
// still signed, so its orchestrator credentials are authentic.
func TestSeedLoaderAcceptsAnExpiredButSignedConfig(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	codexPath, _ := cronSeedPaths(t)
	writeCronSeedFixture(t, codexPath, config.EngineCodex, time.Now().Add(-time.Hour), priv)

	seed, err := loadAnySeedConfigWithKey(pub)
	if err != nil {
		t.Fatalf("expired config refused as a refresh seed: %v", err)
	}
	if seed.Engine != config.EngineCodex || seed.Orchestrator.APIKey != "seed-api-key-codex" {
		t.Fatalf("seed=%+v", seed)
	}
}

func TestSeedLoaderPrefersAnUnexpiredSiblingEngine(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	codexPath, claudePath := cronSeedPaths(t)
	writeCronSeedFixture(t, codexPath, config.EngineCodex, time.Now().Add(-time.Hour), priv)
	writeCronSeedFixture(t, claudePath, config.EngineClaude, time.Now().Add(24*time.Hour), priv)

	seed, err := loadAnySeedConfigWithKey(pub)
	if err != nil {
		t.Fatal(err)
	}
	if seed.Engine != config.EngineClaude {
		t.Fatalf("seed engine=%q, want the unexpired claude config", seed.Engine)
	}
}

func TestSeedLoaderRejectsAnExpiredConfigSignedByAnotherKey(t *testing.T) {
	trusted, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	_, forged, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	codexPath, _ := cronSeedPaths(t)
	writeCronSeedFixture(t, codexPath, config.EngineCodex, time.Now().Add(-time.Hour), forged)

	if seed, err := loadAnySeedConfigWithKey(trusted); err == nil {
		t.Fatalf("unverifiable config used as a seed: %+v", seed)
	}
}

func suspendedConfig(engine string, host config.Host, suspended ...string) *config.Config {
	host.EnginesList = []string{config.EngineCodex, config.EngineClaude}
	host.FleetDisabledEngines = suspended
	return &config.Config{Engine: engine, Host: host}
}

// A fleet-suspended engine still answers its config probe with 200. Its config
// and alias must be kept exactly like an enabled engine's — suspension is a
// pause, never the host-level removal that deletes both.
func TestAuthoritativeSuspendedEngineKeepsConfigAndAlias(t *testing.T) {
	for _, tc := range []struct {
		name      string
		suspended []string
	}{
		{name: "one engine suspended", suspended: []string{config.EngineClaude}},
		{name: "every engine suspended", suspended: []string{config.EngineCodex, config.EngineClaude}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("HOME", t.TempDir())
			dir := t.TempDir()
			cxx := filepath.Join(dir, "cxx")
			if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
				t.Fatal(err)
			}
			for _, alias := range []string{"cdx", "clx"} {
				if err := os.Symlink("cxx", filepath.Join(dir, alias)); err != nil {
					t.Fatal(err)
				}
			}
			host := config.Host{ID: 7, FQDN: "host.example.com"}
			seed := suspendedConfig(config.EngineCodex, host, tc.suspended...)
			oldFetch, oldPersist, oldRemove := fetchAuthoritative, persistAuthoritative, removeEngineConfig
			var persisted, removed []string
			fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
				return &fleetconfig.Fetched{Config: suspendedConfig(engine, host, tc.suspended...)}, nil
			}
			persistAuthoritative = func(_ context.Context, item *fleetconfig.Fetched) error {
				persisted = append(persisted, item.Config.Engine)
				return nil
			}
			removeEngineConfig = func(_ context.Context, engine string) error {
				removed = append(removed, engine)
				return nil
			}
			t.Cleanup(func() {
				fetchAuthoritative, persistAuthoritative, removeEngineConfig = oldFetch, oldPersist, oldRemove
			})

			configs, engines, _, err := refreshAuthoritative(context.Background(), seed, cxx, io.Discard)
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(engines, []string{config.EngineCodex, config.EngineClaude}) || len(configs) != 2 {
				t.Fatalf("suspended engine dropped from the authoritative set: %q", engines)
			}
			if !reflect.DeepEqual(persisted, []string{config.EngineCodex, config.EngineClaude}) || len(removed) != 0 {
				t.Fatalf("persisted=%q removed=%q", persisted, removed)
			}
			for _, alias := range []string{"cdx", "clx"} {
				if target, err := os.Readlink(filepath.Join(dir, alias)); err != nil || target != "cxx" {
					t.Fatalf("suspended %s alias changed: target=%q err=%v", alias, target, err)
				}
			}
		})
	}
}

// Defensive half: a server that refused a suspended engine's config with a
// fleet-scoped 403 must not trigger the removal reserved for host scope.
func TestAuthoritativeFleetScoped403PreservesEngineState(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	dir := t.TempDir()
	cxx := filepath.Join(dir, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("cxx", filepath.Join(dir, "clx")); err != nil {
		t.Fatal(err)
	}
	host := config.Host{ID: 7, FQDN: "host.example.com"}
	seed := &config.Config{Engine: config.EngineCodex, Host: host}
	oldFetch, oldPersist, oldRemove := fetchAuthoritative, persistAuthoritative, removeEngineConfig
	var removed []string
	fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
		if engine == config.EngineClaude {
			return nil, fleetconfig.ErrEngineSuspended
		}
		return &fleetconfig.Fetched{Config: &config.Config{Engine: engine, Host: host}}, nil
	}
	persistAuthoritative = func(context.Context, *fleetconfig.Fetched) error { return nil }
	removeEngineConfig = func(_ context.Context, engine string) error {
		removed = append(removed, engine)
		return nil
	}
	t.Cleanup(func() {
		fetchAuthoritative, persistAuthoritative, removeEngineConfig = oldFetch, oldPersist, oldRemove
	})
	_, engines, _, err := refreshAuthoritative(context.Background(), seed, cxx, io.Discard)
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(engines, []string{config.EngineCodex}) || len(removed) != 0 {
		t.Fatalf("engines=%q removed=%q", engines, removed)
	}
	if target, err := os.Readlink(filepath.Join(dir, "clx")); err != nil || target != "cxx" {
		t.Fatalf("suspended clx alias removed: target=%q err=%v", target, err)
	}
}

func TestCoordinatorSkipsSuspendedEngineTickAndResumesWhenReenabled(t *testing.T) {
	stubCoordinator(t)
	suspended := true
	refreshRunConfigs = func(context.Context, *config.Config, string, io.Writer) ([]*config.Config, []string, string, error) {
		var list []string
		if suspended {
			list = []string{config.EngineClaude}
		}
		host := config.Host{ID: 7, FQDN: "host.example.com"}
		return []*config.Config{
			suspendedConfig(config.EngineCodex, host, list...),
			suspendedConfig(config.EngineClaude, host, list...),
		}, []string{config.EngineCodex, config.EngineClaude}, "/fixture/cxx", nil
	}
	var ticks []string
	runEngineTick = func(_ context.Context, _ string, args, _ []string, _, _ io.Writer) error {
		ticks = append(ticks, args[0])
		return nil
	}
	var out strings.Builder
	if err := Run(context.Background(), nil, false, &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ticks, []string{config.EngineCodex}) {
		t.Fatalf("suspended engine ticked or enabled engine skipped: %q", ticks)
	}
	if !strings.Contains(out.String(), "claude suspended fleet-wide; skipping maintenance tick") {
		t.Fatalf("skip not logged: %q", out.String())
	}

	suspended, ticks = false, nil
	if err := Run(context.Background(), nil, false, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(ticks, []string{config.EngineCodex, config.EngineClaude}) {
		t.Fatalf("re-enabled engine did not resume its tick: %q", ticks)
	}
}

func TestCoordinatorWithEveryEngineSuspendedRunsNothing(t *testing.T) {
	stubCoordinator(t)
	host := config.Host{ID: 7, FQDN: "host.example.com"}
	all := []string{config.EngineCodex, config.EngineClaude}
	refreshRunConfigs = func(context.Context, *config.Config, string, io.Writer) ([]*config.Config, []string, string, error) {
		return []*config.Config{
			suspendedConfig(config.EngineCodex, host, all...),
			suspendedConfig(config.EngineClaude, host, all...),
		}, all, "/fixture/cxx", nil
	}
	var calls []string
	reconcileRunSchedule = func(context.Context, string, bool) error {
		calls = append(calls, "schedule")
		return nil
	}
	ensureAgentService = func(context.Context, string, io.Writer, io.Writer) error {
		calls = append(calls, "service")
		return nil
	}
	runEngineTick = func(_ context.Context, _ string, args, _ []string, _, _ io.Writer) error {
		calls = append(calls, args[0])
		return nil
	}
	if err := Run(context.Background(), nil, false, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	// The schedule stays (re-enable must not need a reinstall); nothing else runs.
	if !reflect.DeepEqual(calls, []string{"schedule"}) {
		t.Fatalf("suspended host did more than keep its schedule: %q", calls)
	}
}

func TestBackgroundWorkerIgnoresSuspendedEngines(t *testing.T) {
	host := config.Host{ID: 7, FQDN: "host.example.com"}
	suspended := suspendedConfig(config.EngineClaude, host, config.EngineClaude)
	suspended.AgentMessaging.Enabled = true
	if backgroundWorkerRequired([]*config.Config{suspended}) {
		t.Fatal("suspended engine still requires the background worker")
	}
	if !backgroundWorkerRequired([]*config.Config{suspended, suspendedConfig(config.EngineCodex, host, config.EngineClaude)}) {
		t.Fatal("an enabled sibling lost its background worker")
	}
}

// Feedback d9e0124c: an empty spool file left by a deleted account (crontab:
// user X unknown) must not abort reconciliation of everyone else.
func TestReconcileSkipsCrontabsOfDeletedUsers(t *testing.T) {
	oldDiscover, oldRead, oldWrite := discoverCrontabOwners, readUserCrontab, writeUserCrontab
	t.Cleanup(func() { discoverCrontabOwners, readUserCrontab, writeUserCrontab = oldDiscover, oldRead, oldWrite })
	discoverCrontabOwners = func() ([]string, error) { return []string{"va-wiki", "alice"}, nil }
	readUserCrontab = func(name string) (string, error) {
		if name == "va-wiki" {
			return "", fmt.Errorf("%w: crontab: user va-wiki unknown", errCrontabUserUnknown)
		}
		return "1 2 * * * old " + Marker + "\n", nil
	}
	written := map[string]string{}
	writeUserCrontab = func(name, body string) error { written[name] = body; return nil }
	if _, err := reconcileManagedUserCrontabs("/usr/local/bin/cxx"); err != nil {
		t.Fatalf("reconcile aborted on a deleted user: %v", err)
	}
	if body, ok := written["alice"]; !ok || strings.Contains(body, Marker) {
		t.Fatalf("alice was not reconciled: %q", written)
	}
}

func TestCoordinatorSummaryMatchesRecordedMaintenanceOutcome(t *testing.T) {
	stubCoordinator(t)
	oldHousekeeping := runHousekeeping
	t.Cleanup(func() { runHousekeeping = oldHousekeeping })
	recorded := func() string {
		t.Helper()
		raw, err := os.ReadFile(filepath.Join(os.Getenv("HOME"), ".cxx", "maintenance.json"))
		if err != nil {
			t.Fatal(err)
		}
		var s maintenance.State
		if err := json.Unmarshal(raw, &s); err != nil {
			t.Fatal(err)
		}
		return s.Outcome
	}
	runHousekeeping = func(context.Context, *config.Config, io.Writer) error { return nil }
	var out strings.Builder
	if err := Run(context.Background(), nil, false, &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if recorded() != "ok" || !strings.HasSuffix(out.String(), "maintenance: ok\n") {
		t.Fatalf("success summary %q recorded %q", out.String(), recorded())
	}
	runHousekeeping = func(context.Context, *config.Config, io.Writer) error { return errors.New("native database locked") }
	out.Reset()
	if err := Run(context.Background(), nil, false, &out, io.Discard); err == nil {
		t.Fatal("housekeeping failure was hidden")
	}
	if recorded() != "failed" || !strings.Contains(out.String(), "maintenance: failed") || strings.Contains(out.String(), "maintenance: ok") {
		t.Fatalf("failure summary %q recorded %q", out.String(), recorded())
	}
}

func TestOrphanReaperRunsBeforeEachHousekeeping(t *testing.T) {
	stubCoordinator(t)
	oldHousekeeping, oldReap := runHousekeeping, reapOrphans
	t.Cleanup(func() { runHousekeeping, reapOrphans = oldHousekeeping, oldReap })
	var calls []string
	reapOrphans = func(_ context.Context, cfg *config.Config, _ io.Writer) error {
		calls = append(calls, "reap:"+cfg.Engine)
		return nil
	}
	runHousekeeping = func(_ context.Context, cfg *config.Config, _ io.Writer) error {
		calls = append(calls, "housekeeping:"+cfg.Engine)
		return nil
	}
	if err := Run(context.Background(), nil, false, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	want := "reap:codex housekeeping:codex reap:claude housekeeping:claude"
	if got := strings.Join(calls, " "); got != want {
		t.Fatalf("order %q, want %q", got, want)
	}
}

func TestNonRootKeepsAnotherAccountsSystemSchedule(t *testing.T) {
	dir := t.TempDir()
	foreign := filepath.Join(dir, "cxx-managed")
	own := filepath.Join(dir, "cdx-managed")
	body := func(user string) string {
		return buildSystemCronBody("/usr/local/bin/cxx", "/c/cdx.json", "/c/clx.json", "/var/log/cxx-cron.log", user, "/home/"+user, "/home/"+user+"/.codex", 30, 4)
	}
	if err := os.WriteFile(foreign, []byte(body("root")), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(own, []byte(body("chris")), 0o644); err != nil {
		t.Fatal(err)
	}
	oldUID, oldCurrent, oldRemove := effectiveUID, currentCrontabUser, removeSystemSchedule
	var removed []string
	effectiveUID = func() int { return 1000 }
	currentCrontabUser = func() (*user.User, error) { return &user.User{Username: "chris"}, nil }
	removeSystemSchedule = func(path string) error { removed = append(removed, path); return nil }
	t.Cleanup(func() { effectiveUID, currentCrontabUser, removeSystemSchedule = oldUID, oldCurrent, oldRemove })

	for _, path := range []string{foreign, own, filepath.Join(dir, "missing")} {
		if err := removeOwnedSystemSchedule(path); err != nil {
			t.Fatal(err)
		}
	}
	if want := []string{own, filepath.Join(dir, "missing")}; !reflect.DeepEqual(removed, want) {
		t.Fatalf("removed=%q want=%q (root's schedule must survive a chris run)", removed, want)
	}

	removed = nil
	effectiveUID = func() int { return 0 }
	if err := removeOwnedSystemSchedule(foreign); err != nil || !reflect.DeepEqual(removed, []string{foreign}) {
		t.Fatalf("root must still replace any schedule: removed=%q err=%v", removed, err)
	}
}

func TestSystemScheduleUser(t *testing.T) {
	for body, want := range map[string]string{
		buildSystemCronBody("/x/cxx", "/c", "/d", "/l", "chris", "/home/chris", "/home/chris/.codex", 1, 2): "chris",
		"# c\nSHELL=/bin/sh\n@daily root /x/cxx cron run\n":                                                 "root",
		"# only comments\nHOME=/root\n":                                                                     "",
	} {
		if got := systemScheduleUser(body); got != want {
			t.Fatalf("systemScheduleUser(%q)=%q want %q", body, got, want)
		}
	}
}

// Feedback 64e69d0d: a root reconcile kept stripping a private per-user cxx
// install's own nightly line, although the host-wide line maintains only the
// configs of its single cron identity.
func TestRootReconcileKeepsAnotherAccountsPrivateInstallLine(t *testing.T) {
	dir := t.TempDir()
	privateBin := filepath.Join(dir, "home", "chris", ".local", "bin", "cxx")
	configDir := filepath.Join(dir, "home", "chris", ".config", "codex-orchestrator")
	for _, path := range []string{privateBin, filepath.Join(configDir, "cdx.json")} {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte("x"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	rootBin := filepath.Join(dir, "usr", "local", "bin", "cxx")
	if err := os.MkdirAll(filepath.Dir(rootBin), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(rootBin, []byte("x"), 0o755); err != nil {
		t.Fatal(err)
	}
	// Report every file as owned by uid 1000 so the test also holds as root.
	const uid = "1000"
	oldStat := statCronBinary
	t.Cleanup(func() { statCronBinary = oldStat })
	statCronBinary = func(path string) (os.FileInfo, error) {
		info, err := os.Stat(path)
		if err != nil {
			return nil, err
		}
		return ownedFileInfo{FileInfo: info, uid: 1000}, nil
	}
	line := func(bin, config string) string {
		return buildCronLine(30, 4, bin, "/home/chris/.cxx/cron.log", map[string]string{
			"CDX_CONFIG_PATH": config,
			"CLX_CONFIG_PATH": filepath.Join(filepath.Dir(config), "clx.json"),
			"CODEX_HOME":      "/home/chris/.codex",
		})
	}
	private := line(privateBin, filepath.Join(configDir, "cdx.json"))

	oldDiscover, oldRead, oldWrite, oldLookup, oldIdentity := discoverCrontabOwners, readUserCrontab, writeUserCrontab, lookupCrontabUser, resolveCronIdentity
	t.Cleanup(func() {
		discoverCrontabOwners, readUserCrontab, writeUserCrontab, lookupCrontabUser, resolveCronIdentity = oldDiscover, oldRead, oldWrite, oldLookup, oldIdentity
	})
	lookupCrontabUser = func(name string) (*user.User, error) {
		if name == "mallory" {
			return &user.User{Username: name, Uid: "424242"}, nil
		}
		return &user.User{Username: name, Uid: uid}, nil
	}
	resolveCronIdentity = func() (systemCronIdentity, error) { return systemCronIdentity{userName: "root"}, nil }

	cases := []struct {
		name, user, body string
		covered          string
		keep             bool
	}{
		{name: "private install keeps its line", user: "chris", body: "MAILTO=x\n" + private + "\n", keep: true},
		{name: "only one line survives", user: "chris", body: private + "\n" + private + "\n", keep: true},
		{name: "line of the host-wide binary", user: "chris", body: line(rootBin, filepath.Join(configDir, "cdx.json")) + "\n"},
		{name: "account covered by the host-wide line", user: "chris", covered: "chris", body: private + "\n"},
		{name: "legacy persona marker", user: "chris", body: strings.TrimSuffix(private, Marker) + "# cdx-managed-cron\n"},
		{name: "legacy 15-minute line", user: "chris", body: "*/15 * * * *" + strings.TrimPrefix(private, cronSchedule(30, 4)) + "\n"},
		{name: "missing binary", user: "chris", body: line(filepath.Join(dir, "gone", "cxx"), filepath.Join(configDir, "cdx.json")) + "\n"},
		{name: "no config of its own", user: "chris", body: line(privateBin, filepath.Join(dir, "none", "cdx.json")) + "\n"},
		{name: "binary owned by someone else", user: "mallory", body: private + "\n"},
		{name: "root's own line", user: "root", body: private + "\n"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resolveCronIdentity = func() (systemCronIdentity, error) {
				covered := tc.covered
				if covered == "" {
					covered = "root"
				}
				return systemCronIdentity{userName: covered}, nil
			}
			bodies := map[string]string{tc.user: tc.body}
			discoverCrontabOwners = func() ([]string, error) { return []string{tc.user}, nil }
			readUserCrontab = func(name string) (string, error) { return bodies[name], nil }
			writeUserCrontab = func(name, body string) error { bodies[name] = body; return nil }
			if _, err := reconcileManagedUserCrontabs(rootBin); err != nil {
				t.Fatal(err)
			}
			got := strings.Count(bodies[tc.user], "cron run --due")
			if tc.keep && (got != 1 || !strings.Contains(bodies[tc.user], private)) {
				t.Fatalf("private line not kept exactly once: %q", bodies[tc.user])
			}
			if !tc.keep && got != 0 {
				t.Fatalf("covered or stale line kept: %q", bodies[tc.user])
			}
			if strings.HasPrefix(tc.body, "MAILTO=x\n") && !strings.HasPrefix(bodies[tc.user], "MAILTO=x\n") {
				t.Fatalf("unrelated bytes lost: %q", bodies[tc.user])
			}
		})
	}
}

func TestShellTokensReadsBuildCronLineQuoting(t *testing.T) {
	got, ok := shellTokens(`A='it'\''s here' '/opt/c x/cxx' cron run`)
	want := []string{"A=it's here", "/opt/c x/cxx", "cron", "run"}
	if !ok || !reflect.DeepEqual(got, want) {
		t.Fatalf("tokens=%q ok=%v", got, ok)
	}
	if _, ok := shellTokens(`'unterminated`); ok {
		t.Fatal("unterminated quote accepted")
	}
}

type ownedFileInfo struct {
	os.FileInfo
	uid uint32
}

func (f ownedFileInfo) Sys() any { return &posix.Stat_t{Uid: f.uid} }

// Regression for lab.example.org (engines codex -> claude on 2026-11-26): the
// artifact lived off PATH and the PATH directory held an absolute cdx link.
// The authoritative refresh must create clx there and retire the stale cdx,
// not only adjust the aliases beside the artifact.
func TestAuthoritativeEngineChangeConvergesPathPersonaLinks(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	data, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	bin, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	cxx := filepath.Join(data, "cxx")
	if err := os.WriteFile(cxx, []byte("common"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("cxx", filepath.Join(data, "cdx")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(cxx, filepath.Join(bin, "cdx")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	host := config.Host{ID: 7, FQDN: "host.example.com", EnginesList: []string{config.EngineClaude}}
	seed := &config.Config{Engine: config.EngineCodex, Host: host}
	claudeCfg := &config.Config{Engine: config.EngineClaude, Host: host}

	oldFetch, oldPersist, oldRemove := fetchAuthoritative, persistAuthoritative, removeEngineConfig
	fetchAuthoritative = func(_ context.Context, _ *config.Config, engine string) (*fleetconfig.Fetched, error) {
		if engine == config.EngineClaude {
			return &fleetconfig.Fetched{Config: claudeCfg}, nil
		}
		return nil, fleetconfig.ErrEngineDisabled
	}
	persistAuthoritative = func(context.Context, *fleetconfig.Fetched) error { return nil }
	removeEngineConfig = func(context.Context, string) error { return nil }
	t.Cleanup(func() {
		fetchAuthoritative, persistAuthoritative, removeEngineConfig = oldFetch, oldPersist, oldRemove
	})

	if _, err := RefreshForUpdate(context.Background(), seed, cxx, io.Discard); err != nil {
		t.Fatal(err)
	}
	if target, err := os.Readlink(filepath.Join(bin, "clx")); err != nil || target != cxx {
		t.Fatalf("PATH clx target=%q err=%v", target, err)
	}
	if _, err := os.Lstat(filepath.Join(bin, "cdx")); !os.IsNotExist(err) {
		t.Fatalf("stale PATH cdx remains: %v", err)
	}
	if target, err := os.Readlink(filepath.Join(data, "clx")); err != nil || target != "cxx" {
		t.Fatalf("artifact clx target=%q err=%v", target, err)
	}
}

// macOS cron reads no /etc/cron.d: a root-owned cxx (the default BIN_DIR is
// installed through sudo) still gets its nightly line in the caller's crontab.
func TestDarwinScheduleUsesCallerCrontabForRootOwnedBinary(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("needs a binary the caller cannot write")
	}
	for _, goos := range []string{"darwin", "linux"} {
		t.Run(goos, func(t *testing.T) {
			dir := t.TempDir()
			store := filepath.Join(dir, "crontab.txt")
			isolateSystemCronPaths(t)
			t.Setenv("HOME", filepath.Join(dir, "home"))
			t.Setenv("PATH", dir) // fake crontab only, no sudo: never the real spool
			t.Setenv("SUDO_USER", "")
			t.Setenv("TMPDIR", dir)
			script := "#!/bin/sh\nfor last; do :; done\nif [ \"$last\" = -l ]; then\n  [ -f '" + store + "' ] || { echo 'no crontab for test' >&2; exit 1; }\n  while IFS= read -r line; do printf '%s\\n' \"$line\"; done < '" + store + "'\n  exit 0\nfi\n: > '" + store + "'\nwhile IFS= read -r line; do printf '%s\\n' \"$line\" >> '" + store + "'; done\n"
			if err := os.WriteFile(filepath.Join(dir, "crontab"), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			binDir := filepath.Join(dir, "root-owned")
			if err := os.MkdirAll(binDir, 0o755); err != nil {
				t.Fatal(err)
			}
			canonical := filepath.Join(binDir, "cxx")
			if err := os.WriteFile(canonical, []byte("#!/bin/sh\n"), 0o555); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(binDir, 0o555); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(binDir, 0o755) })
			oldGOOS, oldInstall := cronGOOS, installSystemSchedule
			systemCalls := 0
			cronGOOS = goos
			installSystemSchedule = func(string, int, int) error { systemCalls++; return errors.New("no /etc/cron.d") }
			t.Cleanup(func() { cronGOOS, installSystemSchedule = oldGOOS, oldInstall })

			err := reconcileSchedule(context.Background(), canonical, true)
			crontab, _ := os.ReadFile(store)
			if goos == "linux" {
				if err == nil || systemCalls != 1 || len(crontab) != 0 {
					t.Fatalf("linux root-owned binary: err=%v system=%d crontab=%q", err, systemCalls, crontab)
				}
				return
			}
			if err != nil || systemCalls != 0 || !strings.Contains(string(crontab), shellEscape(canonical)+" cron run --due") || !strings.Contains(string(crontab), Marker) {
				t.Fatalf("darwin: err=%v system=%d crontab=%q", err, systemCalls, crontab)
			}
		})
	}
}
