package update

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/configtest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/testhome"
)

type reported struct {
	Attempt string `json:"attempt_id"`
	Target  string `json:"target_version"`
	Phase   string `json:"phase"`
	Reason  string `json:"reason"`
}

// updateServer serves a release and records the phase reports. reportStatus is
// the answer to a report (404 = a server that has no such route).
type updateServer struct {
	*httptest.Server
	mu           sync.Mutex
	reports      []reported
	reportStatus int
	reportHits   int
	apiKey       string
}

func newUpdateServer(t *testing.T, release []byte) *updateServer {
	t.Helper()
	s := &updateServer{reportStatus: http.StatusOK}
	s.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if r.URL.Path == "/host/cxx-update/report" {
			s.reportHits++
			s.apiKey = r.Header.Get("X-API-Key")
			var got reported
			raw, _ := io.ReadAll(r.Body)
			if err := json.Unmarshal(raw, &got); err != nil {
				t.Errorf("report body %q: %v", raw, err)
			}
			s.reports = append(s.reports, got)
			w.WriteHeader(s.reportStatus)
			return
		}
		_, _ = w.Write(release)
	}))
	t.Cleanup(s.Close)
	return s
}

func (s *updateServer) phases() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	var out []string
	for _, r := range s.reports {
		out = append(out, r.Phase)
	}
	return strings.Join(out, ",")
}

// runInstall points Install at a private "installed cxx" and runs it for a
// release whose digest is sha ("" = the real one of body).
func runInstall(t *testing.T, srv *updateServer, body []byte, sha string) (string, error) {
	t.Helper()
	testhome.Isolate(t)
	dest := filepath.Join(t.TempDir(), "cxx")
	if err := os.WriteFile(dest, []byte("old cxx"), 0o755); err != nil {
		t.Fatal(err)
	}
	oldExe, oldCheck := executable, checkCandidate
	executable = func() (string, error) { return dest, nil }
	checkCandidate = func(context.Context, string, *config.Config) error { return nil }
	t.Cleanup(func() { executable, checkCandidate = oldExe, oldCheck })
	if sha == "" {
		sum := sha256.Sum256(body)
		sha = hex.EncodeToString(sum[:])
	}
	cfg := configtest.Config(config.EngineCodex, srv.URL)
	cfg.Orchestrator.APIKey = "host-key"
	cfg.Wrapper.BinaryURL, cfg.Wrapper.BinarySHA256, cfg.Wrapper.Version = "/release", sha, "9.9.9"
	signed := configtest.NewKey(t).Signed(t, cfg)
	return Install(context.Background(), signed, slog.New(slog.DiscardHandler))
}

func TestInstallReportsEveryPhaseInOrder(t *testing.T) {
	body := []byte("#!/bin/sh\nexit 0\n")
	srv := newUpdateServer(t, body)
	if _, err := runInstall(t, srv, body, ""); err != nil {
		t.Fatal(err)
	}
	if got := srv.phases(); got != "started,downloaded,verified,swapped" {
		t.Fatalf("phases = %s", got)
	}
	first := srv.reports[0]
	for _, r := range srv.reports {
		if r.Attempt == "" || r.Attempt != first.Attempt || r.Target != "9.9.9" {
			t.Fatalf("one attempt and its target on every report: %+v", srv.reports)
		}
	}
	if srv.apiKey != "host-key" {
		t.Fatalf("report was not host-authenticated: %q", srv.apiKey)
	}
}

func TestInstallReportsAFailureWithItsReason(t *testing.T) {
	body := []byte("#!/bin/sh\nexit 0\n")
	srv := newUpdateServer(t, body)
	_, err := runInstall(t, srv, body, strings.Repeat("b", 64))
	if err == nil {
		t.Fatal("a wrong digest installed")
	}
	if got := srv.phases(); got != "started,downloaded,failed" {
		t.Fatalf("phases = %s", got)
	}
	last := srv.reports[len(srv.reports)-1]
	if last.Reason == "" || strings.ContainsAny(last.Reason, "\n\t") || len(last.Reason) > maxReasonLength {
		t.Fatalf("failure reason %q", last.Reason)
	}
}

// A report that cannot be delivered never changes the update: not its result,
// not its error.
func TestAnUnreachableOrRefusingServerNeverBlocksTheUpdate(t *testing.T) {
	body := []byte("#!/bin/sh\nexit 0\n")
	for name, status := range map[string]int{"older server without the route": http.StatusNotFound, "server error": http.StatusInternalServerError} {
		t.Run(name, func(t *testing.T) {
			srv := newUpdateServer(t, body)
			srv.reportStatus = status
			dest, err := runInstall(t, srv, body, "")
			if err != nil {
				t.Fatalf("update failed because its report did: %v", err)
			}
			if got, _ := os.ReadFile(dest); string(got) != string(body) {
				t.Fatalf("binary not swapped: %q", got)
			}
			// The first refusal switches the rest of the attempt off.
			if srv.reportHits != 1 {
				t.Fatalf("report attempts after a refusal = %d, want 1", srv.reportHits)
			}
		})
	}
	t.Run("the failure of the update itself stays its own error", func(t *testing.T) {
		srv := newUpdateServer(t, body)
		srv.reportStatus = http.StatusNotFound
		if _, err := runInstall(t, srv, body, strings.Repeat("b", 64)); err == nil || errors.Is(err, errReportRefused) {
			t.Fatalf("err = %v", err)
		}
	})
}

func TestAReportToANeverAnsweringServerIsGivenUp(t *testing.T) {
	r := newReporter(&config.Config{}, "1.0.0")
	r.cfg.Orchestrator.BaseURL = "http://127.0.0.1:1"
	r.send(context.Background(), PhaseStarted, "")
	if !r.off {
		t.Fatal("a failed report did not switch the reporter off")
	}
	var none *reporter
	none.phase(context.Background(), PhaseStarted) // a nil reporter is inert
	none.failed(context.Background(), errors.New("x"))
}
