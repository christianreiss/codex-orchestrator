package housekeeping

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"sort"
	"time"
)

// Hold is the number and size of sessions that stay for one reason.
type Hold struct {
	Reason   string `json:"reason"`
	Sessions int    `json:"sessions"`
	Bytes    int64  `json:"bytes"`
}

func holds(sessions, chosen []session, p Policy, now time.Time) []Hold {
	removed := map[string]bool{}
	for _, s := range chosen {
		removed[s.ID] = true
	}
	byReason := map[string]*Hold{}
	for _, s := range sessions {
		if removed[s.ID] {
			continue
		}
		reason := s.Reason
		switch {
		case s.Protected && reason == "":
			reason = "protected"
		case s.Protected:
		case now.Sub(s.Modified) < time.Duration(p.MinAgeDays)*24*time.Hour:
			reason = "younger_than_minimum_age"
		default:
			reason = "within_policy"
		}
		if byReason[reason] == nil {
			byReason[reason] = &Hold{Reason: reason}
		}
		byReason[reason].Sessions++
		byReason[reason].Bytes += s.Bytes
	}
	var out []Hold
	for _, h := range byReason {
		out = append(out, *h)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Bytes == out[j].Bytes {
			return out[i].Reason < out[j].Reason
		}
		return out[i].Bytes > out[j].Bytes
	})
	return out
}

// longSkip is how long housekeeping may be skipped before output says so.
const longSkip = 7 * 24 * time.Hour

type skipState struct {
	Since    time.Time `json:"since"`
	Reason   string    `json:"reason"`
	Reported time.Time `json:"reported"`
}

// trackSkips remembers since when no run has completed and tells the server
// once a day, or when the reason changes. A run skipped on every tick would
// otherwise only show in cron.log.
func trackSkips(ctx context.Context, o Options, r *Result) {
	dir := filepath.Join(o.Root, ".cxx-housekeeping")
	path := filepath.Join(dir, "skips.json")
	var state skipState
	if raw, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(raw, &state)
	}
	if !o.DryRun {
		switch r.Outcome {
		case "absent", "not_due":
			return
		case "completed", "recovered", "disabled":
			_ = os.Remove(path)
			return
		}
		if state.Since.IsZero() {
			if state.Since = lastRun(o.Root); state.Since.IsZero() {
				state.Since = o.Now
			}
		}
	}
	if state.Since.IsZero() {
		return
	}
	r.SkippedSince = state.Since.UTC().Format(time.RFC3339)
	if o.DryRun || ensureRealDir(o.Root, dir) != nil {
		return
	}
	reason := r.Reason
	if reason == "" {
		reason = r.Outcome
	}
	if reason != state.Reason || o.Now.Sub(state.Reported) >= 24*time.Hour {
		report := *r
		report.Reason = reason
		if o.Server.Report(ctx, report) == nil {
			state.Reason, state.Reported = reason, o.Now
		}
	}
	_ = writeJSON(path, state)
}

// skippedFor is the sentence for a skip that has lasted too long, or "".
func (r Result) skippedFor(now time.Time) string {
	since, err := time.Parse(time.RFC3339, r.SkippedSince)
	if err != nil || now.Sub(since) < longSkip {
		return ""
	}
	return "no completed run since " + since.Format(time.DateOnly)
}
