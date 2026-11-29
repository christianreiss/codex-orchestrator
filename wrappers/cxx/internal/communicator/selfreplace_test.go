package communicator

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"
)

// installedImage writes an executable and returns its image as an owner
// started from it would record it.
func installedImage(t *testing.T) (*executableImage, string) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "cxx")
	if err := os.WriteFile(path, []byte("old"), 0o755); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return &executableImage{path: path, running: info}, path
}

// replaceByRename installs new bytes the way `cxx update` does.
func replaceByRename(t *testing.T, path string) {
	t.Helper()
	tmp := path + ".new"
	if err := os.WriteFile(tmp, []byte("new"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(tmp, path); err != nil {
		t.Fatal(err)
	}
}

func stubAgentsQuiet(t *testing.T, quiet bool) {
	t.Helper()
	previous := nativeAgentsBusy
	nativeAgentsBusy = func() []string {
		if quiet {
			return nil
		}
		return []string{"codex", "claude"}
	}
	t.Cleanup(func() { nativeAgentsBusy = previous })
}

func TestExecutableImageDetectsAtomicReplacement(t *testing.T) {
	image, path := installedImage(t)
	if image.replaced() {
		t.Fatal("an untouched install reads as replaced")
	}
	replaceByRename(t, path)
	if !image.replaced() {
		t.Fatal("an install renamed over the start path was not detected")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if image.replaced() {
		t.Fatal("a missing path is not a replacement: nothing could start a successor from it")
	}
	var none *executableImage
	if none.replaced() {
		t.Fatal("an owner without a recorded image must never retire for it")
	}
}

func TestCurrentExecutableIsNotReplacedAtStart(t *testing.T) {
	image := currentExecutable()
	if image == nil {
		t.Fatal("the running test binary has no image")
	}
	if image.replaced() {
		t.Fatalf("the running image of %s reads as replaced", image.path)
	}
}

// The reported fault: the agent worker / host daemon lease keeps an updated
// owner on the deleted binary forever. A replaced, otherwise quiet owner must
// retire although a lease is still open.
func TestReplacedOwnerRetiresDespiteOpenLease(t *testing.T) {
	stubAgentsQuiet(t, true)
	image, path := installedImage(t)
	s := &server{lastUsed: time.Now(), leases: 2, calls: map[string]*sharedCall{}, image: image}
	_, served := serveUnderSupervision(t, s, 10*time.Millisecond, time.Hour)
	select {
	case err := <-served:
		t.Fatalf("an owner whose binary was not replaced stopped: %v", err)
	case <-time.After(100 * time.Millisecond):
	}
	replaceByRename(t, path)
	select {
	case err := <-served:
		if err != http.ErrServerClosed {
			t.Fatalf("unexpected serve result: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("a replaced owner kept running for its leases")
	}
	if !s.draining.Load() || !s.terminating.Load() {
		t.Fatal("a retiring owner must close admission first")
	}
}

func TestReplacedOwnerWaitsForWorkAndAgents(t *testing.T) {
	cases := map[string]struct {
		quiet    bool
		prepare  func(*server)
		resident bool
	}{
		"request in flight": {quiet: true, prepare: func(s *server) { s.active = 1 }},
		"shared call":       {quiet: true, prepare: func(s *server) { s.calls["k"] = &sharedCall{} }},
		"sync worker":       {quiet: true, prepare: func(s *server) { s.syncCalls = map[string]*syncCall{"k": {}} }},
		// Test binaries have no handover record directory, so this is the
		// fully quiet gate an owner falls back to without a record.
		"native agent without a handover record": {quiet: false, prepare: func(*server) {}},
		"resident":                               {quiet: true, prepare: func(*server) {}, resident: true},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			stubAgentsQuiet(t, tc.quiet)
			image, path := installedImage(t)
			replaceByRename(t, path)
			s := &server{lastUsed: time.Now(), leases: 1, calls: map[string]*sharedCall{}, image: image}
			tc.prepare(s)
			s.resident.Store(tc.resident)
			_, served := serveUnderSupervision(t, s, 10*time.Millisecond, time.Hour)
			select {
			case err := <-served:
				t.Fatalf("owner retired while it must wait: %v", err)
			case <-time.After(200 * time.Millisecond):
			}
			if s.draining.Load() {
				t.Fatal("a waiting owner must keep admitting work")
			}
		})
	}
}

func TestStatusReportsReplacedExecutable(t *testing.T) {
	stubAgentsQuiet(t, false)
	image, path := installedImage(t)
	replaceByRename(t, path)
	s := &server{lastUsed: time.Now(), leases: 1, calls: map[string]*sharedCall{}, image: image}
	if s.retireIfReplaced(func() { t.Fatal("retired while an agent runs") }) {
		t.Fatal("retired while an agent runs")
	}
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest("GET", "http://communicator.local/_comm/status", nil))
	var status map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	if status["executable_replaced"] != true {
		t.Fatalf("status does not report the replaced executable: %s", rec.Body.String())
	}
}

// liveHandoverTiming shrinks the handover timing and gives the owner a record
// directory, which test binaries otherwise lack.
func liveHandoverTiming(t *testing.T, settle, bound time.Duration) string {
	t.Helper()
	dir := t.TempDir()
	previousDir, previousSettle, previousBound, previousProbe, previousDrain := handoverRecordDir, replacedLiveSettle, replacedHandoverBound, replacedQuietProbe, terminateDrain
	handoverRecordDir = func() string { return dir }
	replacedLiveSettle, replacedHandoverBound, replacedQuietProbe, terminateDrain = settle, bound, 20*time.Millisecond, 50*time.Millisecond
	t.Cleanup(func() {
		handoverRecordDir, replacedLiveSettle, replacedHandoverBound, replacedQuietProbe, terminateDrain = previousDir, previousSettle, previousBound, previousProbe, previousDrain
	})
	return dir
}

func readHandoverRecord(t *testing.T, dir, runtimeID string) (handoverRecord, bool) {
	t.Helper()
	raw, err := os.ReadFile(handoverRecordPath(dir, runtimeID))
	if os.IsNotExist(err) {
		return handoverRecord{}, false
	}
	if err != nil {
		t.Fatal(err)
	}
	var rec handoverRecord
	if err := json.Unmarshal(raw, &rec); err != nil {
		t.Fatal(err)
	}
	return rec, true
}

func replacedOwner(image *executableImage, runtimeID string) *server {
	return &server{lastUsed: time.Now(), leases: 3, calls: map[string]*sharedCall{}, image: image, runtimeID: runtimeID, version: "0.9.215"}
}

func replacedOwnerStatus(t *testing.T, s *server) map[string]any {
	t.Helper()
	rec := httptest.NewRecorder()
	s.ServeHTTP(rec, httptest.NewRequest("GET", "http://communicator.local/_comm/status", nil))
	var status map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &status); err != nil {
		t.Fatal(err)
	}
	return status
}

func expectServing(t *testing.T, served chan error, wait time.Duration, why string) {
	t.Helper()
	select {
	case err := <-served:
		t.Fatalf("%s: %v", why, err)
	case <-time.After(wait):
	}
}

func expectStopped(t *testing.T, served chan error, wait time.Duration, why string) {
	t.Helper()
	select {
	case err := <-served:
		if err != http.ErrServerClosed {
			t.Fatalf("unexpected serve result: %v", err)
		}
	case <-time.After(wait):
		t.Fatal(why)
	}
}

// biest.eulie.de, 2026-11-29: an on-demand owner ran 0.9.215 logic for hours
// under 0.9.220 installed because some managed session always ran. A replaced
// owner whose own work is quiet now hands over while native sessions run,
// once the settle period has passed, and records that it did.
func TestReplacedOwnerHandsOverUnderLiveSessionsAtItsOwnQuietPoint(t *testing.T) {
	stubAgentsQuiet(t, false)
	dir := liveHandoverTiming(t, 300*time.Millisecond, time.Hour)
	image, path := installedImage(t)
	s := replacedOwner(image, "ns-live")
	_, served := serveUnderSupervision(t, s, 10*time.Millisecond, time.Hour)
	replaceByRename(t, path)
	expectServing(t, served, 150*time.Millisecond, "handed over before the settle period")
	status := replacedOwnerStatus(t, s)
	if status["handover_due_by"] == nil || status["handover_suppressed"] != nil {
		t.Fatalf("a waiting owner must say when it hands over: %v", status)
	}
	expectStopped(t, served, 3*time.Second, "a replaced owner with live native sessions kept serving old code")
	if !s.draining.Load() || !s.terminating.Load() {
		t.Fatal("a handing-over owner must close admission first")
	}
	rec, ok := readHandoverRecord(t, dir, "ns-live")
	if !ok || rec.Mode != "live" || rec.InstalledPath != path || rec.RunningVersion != "0.9.215" {
		t.Fatalf("live handover not recorded: %+v %v", rec, ok)
	}
	if info, err := os.Stat(handoverRecordPath(dir, "ns-live")); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("handover record must be private: %v %v", info, err)
	}
}

// The owner's own finite work decides the moment: nothing hands over while a
// request, shared call or sync worker is in flight, until the bound. Past it
// the bounded terminate drain applies, as for a console terminate.
func TestReplacedOwnerWaitsForItsOwnWorkUntilTheBound(t *testing.T) {
	cases := map[string]func(*server){
		"request in flight": func(s *server) { s.active = 1 },
		"shared call":       func(s *server) { s.calls["k"] = &sharedCall{} },
		"sync worker":       func(s *server) { s.syncCalls = map[string]*syncCall{"k": {}} },
	}
	for name, prepare := range cases {
		t.Run(name, func(t *testing.T) {
			stubAgentsQuiet(t, false)
			dir := liveHandoverTiming(t, 10*time.Millisecond, 600*time.Millisecond)
			image, path := installedImage(t)
			replaceByRename(t, path)
			s := replacedOwner(image, "ns-bound")
			prepare(s)
			started := time.Now()
			_, served := serveUnderSupervision(t, s, 10*time.Millisecond, time.Hour)
			expectServing(t, served, 300*time.Millisecond, "handed over while its own work was in flight")
			if s.draining.Load() {
				t.Fatal("a waiting owner must keep admitting work")
			}
			if _, ok := readHandoverRecord(t, dir, "ns-bound"); ok {
				t.Fatal("recorded a handover that did not happen")
			}
			expectStopped(t, served, 3*time.Second, "the handover bound did not end the wait")
			if elapsed := time.Since(started); elapsed < 600*time.Millisecond {
				t.Fatalf("handed over after %s, before the bound", elapsed)
			}
			if rec, ok := readHandoverRecord(t, dir, "ns-bound"); !ok || rec.Mode != "bound" {
				t.Fatalf("bounded handover not recorded: %+v", rec)
			}
		})
	}
}

func TestOwnerWithUnchangedBinaryNeverHandsOver(t *testing.T) {
	stubAgentsQuiet(t, false)
	dir := liveHandoverTiming(t, time.Millisecond, 50*time.Millisecond)
	image, _ := installedImage(t)
	s := replacedOwner(image, "ns-same")
	s.active = 1
	_, served := serveUnderSupervision(t, s, 10*time.Millisecond, time.Hour)
	expectServing(t, served, 400*time.Millisecond, "an owner whose binary is unchanged stopped")
	if s.draining.Load() || s.exeReplaced.Load() {
		t.Fatal("an unchanged binary must not start a handover")
	}
	if _, ok := readHandoverRecord(t, dir, "ns-same"); ok {
		t.Fatal("recorded a handover for an unchanged binary")
	}
	if status := replacedOwnerStatus(t, s); status["handover_due_by"] != nil || status["executable_replaced"] != nil {
		t.Fatalf("status reports a handover for an unchanged binary: %v", status)
	}
}

// One live handover per installed binary and namespace: a successor that
// still runs a replaced image for the same install keeps the fully quiet
// gate, past the bound too, so a handover that did not take effect cannot
// turn into a restart storm. A new install, or another namespace (another
// server), hands over again.
func TestNoRepeatedHandoverForTheSameInstalledBinary(t *testing.T) {
	stubAgentsQuiet(t, false)
	dir := liveHandoverTiming(t, 10*time.Millisecond, 100*time.Millisecond)
	image, path := installedImage(t)
	replaceByRename(t, path)
	first := replacedOwner(image, "ns-once")
	_, served := serveUnderSupervision(t, first, 10*time.Millisecond, time.Hour)
	expectStopped(t, served, 3*time.Second, "the first owner did not hand over")
	if _, ok := readHandoverRecord(t, dir, "ns-once"); !ok {
		t.Fatal("first handover not recorded")
	}

	// The successor came up on the old image again (same running file, same
	// install at the path): the handover did not take effect.
	again := replacedOwner(&executableImage{path: path, running: image.running}, "ns-once")
	again.active = 1
	_, served = serveUnderSupervision(t, again, 10*time.Millisecond, time.Hour)
	expectServing(t, served, 500*time.Millisecond, "handed over a second time to the same install")
	again.mu.Lock()
	again.active = 0
	again.mu.Unlock()
	expectServing(t, served, 200*time.Millisecond, "handed over a second time to the same install while native sessions run")
	if status := replacedOwnerStatus(t, again); status["handover_suppressed"] != "already_handed_over" || status["handover_due_by"] != nil {
		t.Fatalf("status does not say why the owner waits: %v", status)
	}

	// Another namespace with the same install is a different owner.
	other := replacedOwner(&executableImage{path: path, running: image.running}, "ns-other")
	_, served = serveUnderSupervision(t, other, 10*time.Millisecond, time.Hour)
	expectStopped(t, served, 3*time.Second, "an owner of another namespace inherited the suppression")

	// A newer install starts fresh.
	replaceByRename(t, path)
	newer := replacedOwner(&executableImage{path: path, running: image.running}, "ns-once")
	_, served = serveUnderSupervision(t, newer, 10*time.Millisecond, time.Hour)
	expectStopped(t, served, 3*time.Second, "a newer install did not get its handover")
}

// Without a record the successor could consult, a handover under live
// sessions is not single-shot, so the owner keeps the fully quiet gate.
func TestReplacedOwnerWithoutRecordKeepsTheQuietGate(t *testing.T) {
	cases := map[string]struct {
		dir    func(t *testing.T) string
		reason string
	}{
		"unreadable record": {reason: "record_unavailable", dir: func(t *testing.T) string {
			blocked := filepath.Join(t.TempDir(), "file")
			if err := os.WriteFile(blocked, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			return filepath.Join(blocked, "dir")
		}},
		"unwritable record": {reason: "record_unwritable", dir: func(t *testing.T) string {
			if os.Geteuid() == 0 {
				t.Skip("root ignores directory permissions")
			}
			dir := filepath.Join(t.TempDir(), "ro")
			if err := os.Mkdir(dir, 0o500); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { os.Chmod(dir, 0o700) })
			return dir
		}},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			stubAgentsQuiet(t, false)
			liveHandoverTiming(t, time.Millisecond, 50*time.Millisecond)
			dir := tc.dir(t)
			handoverRecordDir = func() string { return dir }
			image, path := installedImage(t)
			replaceByRename(t, path)
			s := replacedOwner(image, "ns-norecord")
			_, served := serveUnderSupervision(t, s, 10*time.Millisecond, time.Hour)
			expectServing(t, served, 400*time.Millisecond, "handed over without a record")
			if s.draining.Load() {
				t.Fatal("an owner without a handover record must keep admitting work")
			}
			if status := replacedOwnerStatus(t, s); status["handover_suppressed"] != tc.reason {
				t.Fatalf("status does not say why the owner waits: %v", status["handover_suppressed"])
			}
		})
	}
}
