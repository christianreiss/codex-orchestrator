package accountscli

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/goldentest"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/poolview"
)

// The account table is plain text with no colour, so the golden is the exact
// output. Neutral example.net data; one account in use, one paused, one unverified.
const goldenPool = `{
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

func TestGoldenPrintAccounts(t *testing.T) {
	for _, tc := range []struct{ name, engine, product, prefix, raw string }{
		{"accounts_codex.golden", "codex", "Codex", "cdx", goldenPool},
		{"accounts_claude.golden", "claude", "Claude", "clx", goldenPool},
		{"accounts_grok_empty.golden", "grok", "Grok", "cgx", `{"policy":{"mode":"auto","strategy":"exhaust","soft_ceiling":90,"hard_ceiling":99,"min_dwell_minutes":15},"accounts":[]}`},
	} {
		var view poolview.View
		if err := json.Unmarshal([]byte(tc.raw), &view); err != nil {
			t.Fatal(err)
		}
		view.Engine = tc.engine
		var out bytes.Buffer
		PrintAccounts(&out, view, 0, tc.product, tc.prefix)
		goldentest.Assert(t, tc.name, out.String())
	}
}
