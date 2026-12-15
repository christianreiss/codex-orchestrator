package main

import (
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountscli"
	cdx "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

var products = map[string]string{"codex": "Codex", "claude": "Claude", "grok": "Grok", "kimi": "Kimi Code"}

// accountsFixture is a GET /auth/accounts answer with neutral data: one
// account in use, one paused at its limit, one still unverified, plus a
// pending switch, a recommendation and the pool pace line.
const accountsFixture = `{
 "policy":{"mode":"auto","strategy":"balanced","spread":"tight","spread_points":10,"min_dwell_minutes":15},
 "bound_account_id":1,"binding_generation":4,
 "accounts":[
  {"id":1,"label":"ada","email":"ada@example.net","state":"enabled","verified":true,"plan":"Pro","short_used_percent":32.4,"weekly_used_percent":64,"active_sessions":2,"pace":"on pace"},
  {"id":2,"label":"grace@example.net","state":"paused","verified":true,"plan":"Max","short_used_percent":100,"weekly_used_percent":97.2,"pace":"ahead +12"},
  {"id":3,"label":"linus","email":"linus@example.net","state":"enabled","verified":false,"short_used_percent":null,"weekly_used_percent":null}
 ],
 "account_switch":{"account_id":3,"account_label":"linus","binding_generation":5,"reason":"quota"},
 "recommendation":{"action":"switch","account_id":3,"message":"ada is at 32 % of 5h; linus has headroom once verified."},
 "pace":{"verdict":"ahead","line":"pool is 8 points ahead of the weekly pace"}
}`

func previewAccounts(w io.Writer, engine, prefix string, empty bool) {
	var view poolview.View
	raw := accountsFixture
	if empty {
		raw = `{"policy":{"mode":"auto","strategy":"exhaust","soft_ceiling":90,"hard_ceiling":99,"min_dwell_minutes":15},"accounts":[]}`
	}
	if err := json.Unmarshal([]byte(raw), &view); err != nil {
		fmt.Fprintln(w, "terminal-preview:", err)
		return
	}
	view.Engine = engine
	accountscli.PrintAccounts(w, view, 0, products[engine], prefix)
}

// doctorFailReport is a doctor card where checks fail, not only warn. Client
// and Settings carry no step of their own, so they read as information (T-1).
func doctorFailReport(engine, prefix, version string) cdx.DoctorReport {
	return cdx.DoctorReport{
		Engine: prefix, When: time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC),
		Rows: []cdx.DoctorRow{
			{Label: "Config", Tone: cdx.ToneOK, Value: "signature verified; engine " + engine},
			{Label: "Client", Tone: cdx.ToneWarn, Value: engine + " " + version + " is older than the fleet target"},
			{Label: "Auth", Tone: cdx.ToneFail, Value: "credentials rejected by the server"},
			{Label: "API", Tone: cdx.ToneFail, Value: "https://orchestrator.example.net unreachable: connection refused"},
			{Label: "Settings", Tone: cdx.ToneWarn, Value: "local settings changed since the last fleet sync"},
			{Label: "Cron", Tone: cdx.ToneFail, Value: "no shared cxx schedule installed"},
		},
		Hints: []string{
			"Check the network, then retry `" + prefix + " doctor`.",
			"Run `" + prefix + " auth-upload` once the server is reachable.",
			"Run `cxx cron install` to restore the schedule.",
		},
		Result: cdx.DoctorRow{Label: "result", Tone: cdx.ToneFail, Value: "3 checks failed; the launch will not start."},
	}
}

// applyStatusRed turns the boot card input into a failing `status`: red
// health dots, exhausted quota with its block line, a pool of accounts.
func applyStatusRed(in *cdx.ScreenInput, prefix string) {
	in.WrapperTone = cdx.ToneDim
	in.WrapperTarget = "0.9.254"
	in.CodexTone = cdx.ToneDim
	for i := range in.Dots {
		switch in.Dots[i].Name {
		case "api", "auth":
			in.Dots[i].Tone = cdx.ToneFail
		case "config":
			in.Dots[i].Tone, in.Dots[i].Note = cdx.ToneDim, terminalui.RetriesNote
		}
		in.Dots[i].Updated = false
	}
	in.QuotaRows[0].Used, in.QuotaRows[0].ResetAfter = 100, 41*time.Minute
	in.QuotaRows[1].Used = 97
	in.QuotaBlock = "Every account in the pool has reached its 5h limit."
	pct := func(v int) *int { return &v }
	in.QuotaAccounts = []terminalui.QuotaAccount{
		{ID: 1, Label: "ada", Short: pct(100), Weekly: pct(97), Bound: true, Note: "in use", NoteTone: cdx.ToneWarn, WarnAtPct: 80, BlockAtPct: 95},
		{ID: 2, Label: "grace", Short: pct(100), Weekly: pct(88), Note: "at limit", NoteTone: cdx.ToneFail, WarnAtPct: 80, BlockAtPct: 95},
		{ID: 3, Label: "linus", Note: "unverified", NoteTone: cdx.ToneWarn},
	}
	in.ResultLabel, in.ResultTone = "Sign-in was rejected and the server is unreachable. Run `"+prefix+" doctor` for details.", cdx.ToneFail
}
