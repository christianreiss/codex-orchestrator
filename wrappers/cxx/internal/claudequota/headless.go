package claudequota

// Headless runs (`claude -p`: wakes, relays, the host daemon, agent_spawn
// helpers) never draw a statusline, so Claude Code's `rate_limits` payload
// never reaches `claude-quota-statusline` for them. With
// `--output-format stream-json` the same run prints a `rate_limit_event` line
// whenever the provider's rate-limit headers change (recorded shape:
// testdata/headless-rate-limit-event.jsonl, native 2.1.263). This file reads
// those lines from a run's stdout and relays them through the statusline's
// own throttle and ingest route (`source: "headless"`). Nothing new is
// fetched: the run produced the data already.

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
)

func init() {
	claude.HeadlessStdout = func() (io.Writer, func()) {
		tap := &Tap{}
		return tap, tap.Report
	}
}

const (
	// maxEventLine bounds one buffered partial line; longer lines are skipped
	// (an assistant message can be large, a rate-limit event never is).
	maxEventLine = 64 << 10
	eventMarker  = `"rate_limit_event"`
)

type rateLimitWindow struct {
	Utilization *float64 `json:"utilization"`
	ResetsAt    int64    `json:"resetsAt"`
}

// rateLimitInfo is the `rate_limit_info` object of a stream-json
// `rate_limit_event`. `utilization` is a fraction of the window (0.74 is
// 74 %; it can exceed 1), `resetsAt` is Unix seconds.
type rateLimitInfo struct {
	Status         string                     `json:"status"`
	ResetsAt       int64                      `json:"resetsAt"`
	RateLimitType  string                     `json:"rateLimitType"`
	Utilization    *float64                   `json:"utilization"`
	UnifiedWindows map[string]rateLimitWindow `json:"unifiedWindows"`
}

type rateLimitEvent struct {
	Type string        `json:"type"`
	Info rateLimitInfo `json:"rate_limit_info"`
}

func windowFromFraction(fraction float64, resetsAt int64) *reportWindow {
	if math.IsNaN(fraction) || math.IsInf(fraction, 0) || fraction < 0 {
		return nil
	}
	w := &reportWindow{UsedPercent: fraction * 100}
	if resetsAt > 0 {
		w.ResetsAt = time.Unix(resetsAt, 0).UTC().Format(time.RFC3339)
	}
	return w
}

// windowsOf maps one event to the two windows the server stores. Only
// five_hour and seven_day count; per-model and overage windows are not the
// pool's quota. A `rejected` status means the provider refused the request at
// that window's limit, so the window is full whatever its figure says.
func (e rateLimitEvent) windowsOf() (fiveHour, sevenDay *reportWindow) {
	info := e.Info
	pick := func(name string) *reportWindow {
		var w *reportWindow
		if unified, ok := info.UnifiedWindows[name]; ok && unified.Utilization != nil {
			w = windowFromFraction(*unified.Utilization, unified.ResetsAt)
		} else if info.RateLimitType == name && info.Utilization != nil {
			w = windowFromFraction(*info.Utilization, info.ResetsAt)
		}
		if info.Status == "rejected" && info.RateLimitType == name && info.ResetsAt > 0 {
			if w == nil {
				w = windowFromFraction(1, info.ResetsAt)
			}
			w.UsedPercent = math.Max(w.UsedPercent, 100)
		}
		return w
	}
	return pick("five_hour"), pick("seven_day")
}

// parseRateLimitLine decodes one stdout line; ok is false for any other line.
func parseRateLimitLine(line []byte) (rateLimitEvent, bool) {
	if !bytes.Contains(line, []byte(eventMarker)) {
		return rateLimitEvent{}, false
	}
	var event rateLimitEvent
	if json.Unmarshal(bytes.TrimSpace(line), &event) != nil || event.Type != "rate_limit_event" {
		return rateLimitEvent{}, false
	}
	return event, true
}

// Tap is an io.Writer that watches a headless run's stream-json stdout. It
// keeps the newest reading of each window; Report relays them once the run is
// over. It never fails a write.
type Tap struct {
	mu       sync.Mutex
	partial  []byte
	skipping bool
	fiveHour *reportWindow
	sevenDay *reportWindow
}

func (t *Tap) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	rest := p
	for len(rest) > 0 {
		i := bytes.IndexByte(rest, '\n')
		if i < 0 {
			if !t.skipping {
				if len(t.partial)+len(rest) > maxEventLine {
					t.partial, t.skipping = t.partial[:0], true
				} else {
					t.partial = append(t.partial, rest...)
				}
			}
			break
		}
		if !t.skipping && len(t.partial)+i <= maxEventLine {
			t.observe(append(t.partial, rest[:i]...))
		}
		t.partial, t.skipping = t.partial[:0], false
		rest = rest[i+1:]
	}
	return len(p), nil
}

func (t *Tap) observe(line []byte) {
	event, ok := parseRateLimitLine(line)
	if !ok {
		return
	}
	fiveHour, sevenDay := event.windowsOf()
	if fiveHour != nil {
		t.fiveHour = fiveHour
	}
	if sevenDay != nil {
		t.sevenDay = sevenDay
	}
}

// Readings returns what the run reported so far.
func (t *Tap) Readings() (fiveHour, sevenDay *reportWindow) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(t.partial) > 0 && !t.skipping {
		t.observe(append([]byte(nil), t.partial...))
	}
	return t.fiveHour, t.sevenDay
}

// Report relays the run's readings through the statusline's throttle and
// ingest route. Silent on any failure: a finished run never fails on account
// of its usage report.
func (t *Tap) Report() {
	fiveHour, sevenDay := t.Readings()
	if fiveHour == nil && sevenDay == nil {
		return
	}
	cfg := loadReportConfig()
	if cfg == nil {
		return
	}
	account := boundAccount(loadBinding(cfg))
	statePath, err := stateFilePath(account)
	if err != nil {
		return
	}
	reportIfDue(cfg, account, statePath, "headless", fiveHour, sevenDay, time.Now().UTC())
}
