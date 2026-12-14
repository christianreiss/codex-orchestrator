// Package quotaadvice compares reported quotas without probing the providers.
package quotaadvice

import (
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"math"
	"time"
)

type Settings struct {
	Mode           string `json:"mode"`
	HighUsage      int    `json:"high_usage_percent"`
	ProjectedUsage int    `json:"projected_usage_percent"`
	MinGap         int    `json:"min_pressure_gap"`
	MaxAgeMinutes  int    `json:"max_age_minutes"`
	RememberDay    bool   `json:"remember_day"`
}
type Window struct {
	Used    *int   `json:"used_percent"`
	Seconds int64  `json:"limit_seconds"`
	ResetAt string `json:"reset_at"`
}
type Snapshot struct {
	Available    bool     `json:"available"`
	Status       string   `json:"status"`
	FetchedAt    string   `json:"fetched_at"`
	LimitReached bool     `json:"limit_reached"`
	Windows      []Window `json:"windows"`
	// Pool is present when the engine has more than one provider account.
	// The windows above then belong to the bound account (requesting engine)
	// or to the account a new launch would get (other engine).
	Pool *Pool `json:"pool,omitempty"`
}

// PoolAccount is one account of an engine's provider pool.
type PoolAccount struct {
	ID         int64    `json:"id"`
	Label      string   `json:"label"`
	Usable     bool     `json:"usable"`
	Score      *float64 `json:"score"`
	ShortUsed  *float64 `json:"short_used_percent"`
	WeeklyUsed *float64 `json:"weekly_used_percent"`
}

// Pool is the server's view of an engine's provider pool. Headroom is the
// server's verdict (same rule as the pool recommendation): another usable
// account of the requesting engine, or any usable account of the other
// engine, is below the pool policy's ceiling. Unmeasured accounts count as
// unused.
type Pool struct {
	BoundAccountID  *int64        `json:"bound_account_id"`
	LaunchAccountID *int64        `json:"launch_account_id"`
	Headroom        bool          `json:"headroom"`
	Accounts        []PoolAccount `json:"accounts"`
}

// Multi reports a pool with more than one account.
func (p *Pool) Multi() bool { return p != nil && len(p.Accounts) > 1 }

type Comparison struct {
	Settings Settings `json:"settings"`
	Codex    Snapshot `json:"codex"`
	Claude   Snapshot `json:"claude"`
	Grok     Snapshot `json:"grok"`
	Kimi     Snapshot `json:"kimi"`
}
type Pressure struct {
	Valid         bool
	Score         float64
	Used          int
	Projected     int
	WindowSeconds int64
	ResetAt       time.Time
	Age           time.Duration
	Reason        string
}

func (c *Comparison) Snapshot(engine string) Snapshot {
	switch engine {
	case "codex":
		return c.Codex
	case "claude":
		return c.Claude
	case "grok":
		return c.Grok
	case "kimi":
		return c.Kimi
	default:
		return Snapshot{Status: "unavailable"}
	}
}
func (s Settings) valid() bool {
	return (s.Mode == "off" || s.Mode == "hint" || s.Mode == "ask") && s.HighUsage >= 1 && s.HighUsage <= 100 && s.ProjectedUsage >= 100 && s.ProjectedUsage <= 500 && s.MinGap >= 1 && s.MinGap <= 100 && s.MaxAgeMinutes >= 1 && s.MaxAgeMinutes <= 120
}
func Evaluate(s Snapshot, cfg Settings, now time.Time) Pressure {
	bad := func(reason string) Pressure { return Pressure{Reason: reason} }
	if !cfg.valid() {
		return bad("invalid advice settings")
	}
	if !s.Available {
		return bad("provider not configured on this host")
	}
	if s.Status != "ok" && s.Status != "success" {
		return bad("quota telemetry unavailable")
	}
	fetched, err := time.Parse(time.RFC3339, s.FetchedAt)
	if err != nil || fetched.After(now.Add(time.Minute)) {
		return bad("invalid measurement timestamp")
	}
	age := now.Sub(fetched)
	if age > time.Duration(cfg.MaxAgeMinutes)*time.Minute {
		return bad("quota measurement is stale")
	}
	best := Pressure{Age: max(age, 0)}
	for _, w := range s.Windows {
		if w.Used == nil {
			continue
		}
		if *w.Used < 0 || *w.Used > 100 {
			return bad("invalid quota percentage")
		}
		reset, err := time.Parse(time.RFC3339, w.ResetAt)
		if err == nil && !reset.After(now) {
			return bad("quota reset passed; awaiting a new measurement")
		}
		if err == nil && w.Seconds > 0 && reset.Sub(fetched) > time.Duration(w.Seconds)*time.Second+time.Minute {
			return bad("reset outside quota window")
		}
		p := Pressure{Valid: true, Used: *w.Used, Age: max(age, 0), WindowSeconds: w.Seconds, Score: float64(*w.Used) * 100 / float64(cfg.HighUsage)}
		if err == nil {
			p.ResetAt = reset
			remaining := int64(reset.Sub(fetched) / time.Second)
			if terminalui.ProjectionReady(w.Seconds, remaining) {
				p.Projected = terminalui.ProjectUsage(*w.Used, w.Seconds, remaining)
				p.Score = math.Max(p.Score, float64(p.Projected)*100/float64(cfg.ProjectedUsage))
			}
		}
		if !best.Valid || p.Score > best.Score {
			best = p
		}
	}
	if !best.Valid {
		return bad("no measured quota windows")
	}
	if s.LimitReached {
		best.Score = math.Max(best.Score, 100)
	}
	return best
}
func Recommend(current, alternative Pressure, cfg Settings) bool {
	return current.Valid && alternative.Valid && current.Score >= 100 && alternative.Score < 100 && current.Score-alternative.Score >= float64(cfg.MinGap)
}

// Compare renders p as one bar row of the interactive comparison.
func (p Pressure) Compare(label string, now time.Time) terminalui.QuotaCompare {
	r := terminalui.QuotaCompare{Label: label, Used: p.Used, Projected: p.Projected, Window: time.Duration(p.WindowSeconds) * time.Second, Age: p.Age}
	if !p.ResetAt.IsZero() {
		r.ResetIn = p.ResetAt.Sub(now)
	}
	return r
}
func (p Pressure) Description(now time.Time) string {
	if !p.Valid {
		return p.Reason
	}
	window := "quota"
	if p.WindowSeconds > 0 {
		window = terminalui.WindowWords(time.Duration(p.WindowSeconds) * time.Second)
	}
	reset := "reset unknown"
	if !p.ResetAt.IsZero() {
		reset = "resets in " + terminalui.ResetInText(p.ResetAt.Sub(now))
	}
	projection := ""
	if p.Projected > 0 {
		projection = fmt.Sprintf(", estimated %d%% at reset", p.Projected)
	}
	return fmt.Sprintf("%s: %d%% used%s; %s; measured %s ago", window, p.Used, projection, reset, p.Age.Round(time.Second))
}
