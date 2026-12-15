package update

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// The phases of a self-update this host reports to the orchestrator, in order.
// The console draws its steps from them and from nothing else; a build that
// predates this report sends none, and the console shows no steps for it.
const (
	PhaseStarted    = "started"    // the update began (after the lock)
	PhaseDownloaded = "downloaded" // the release is on disk: downloaded, or taken from the prefetch
	PhaseVerified   = "verified"   // digest matched and the binary passed its self-check
	PhaseSwapped    = "swapped"    // the installed binary was replaced
	PhaseFailed     = "failed"     // the attempt ended without a swap, with a reason
)

const (
	reportTimeout   = 5 * time.Second
	maxReasonLength = 300
)

// reporter sends the phases of one update attempt. It is best-effort by
// construction: no method returns an error, a report never blocks longer than
// reportTimeout, and the first report that fails switches the rest of the
// attempt off, so an unreachable server costs one timeout, not one per phase.
type reporter struct {
	cfg     *config.Config
	attempt string
	target  string
	off     bool
}

func newReporter(cfg *config.Config, target string) *reporter {
	return &reporter{cfg: cfg, attempt: uuid.NewString(), target: target}
}

// phase reports a phase reached. It is a no-op on a nil reporter.
func (r *reporter) phase(ctx context.Context, phase string) { r.send(ctx, phase, "") }

// failed reports that the attempt ended without a swap, once and with its
// reason. ctx may already be canceled (the attempt timed out): the report
// has its own deadline.
func (r *reporter) failed(ctx context.Context, err error) {
	if r == nil || err == nil {
		return
	}
	r.send(context.WithoutCancel(ctx), PhaseFailed, reasonOf(err))
}

func reasonOf(err error) string {
	reason := strings.Join(strings.Fields(err.Error()), " ")
	if len(reason) > maxReasonLength {
		reason = reason[:maxReasonLength]
	}
	return reason
}

func (r *reporter) send(ctx context.Context, phase, reason string) {
	if r == nil || r.off {
		return
	}
	if err := r.post(ctx, phase, reason); err != nil {
		r.off = true
	}
}

func (r *reporter) post(ctx context.Context, phase, reason string) error {
	body := map[string]string{"attempt_id": r.attempt, "target_version": r.target, "phase": phase}
	if reason != "" {
		body["reason"] = reason
	}
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, reportTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(r.cfg.Orchestrator.BaseURL, "/")+"/host/cxx-update/report", bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("X-API-Key", r.cfg.Orchestrator.APIKey)
	communicator.SetAPIHeader(req.Header)
	req.Header.Set("Content-Type", "application/json")
	client, err := HTTPClient(r.cfg)
	if err != nil {
		return err
	}
	client.Timeout = reportTimeout
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != http.StatusOK {
		return errReportRefused
	}
	return nil
}

// An older server has no such route (404), a newer one may refuse: either way
// the update goes on and the remaining phases stay unsent.
var errReportRefused = errors.New("cxx update report refused")
