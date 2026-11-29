package poolview

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// room is the server's own `text.*` of the "room" example of quota pace v1.
const roomPoolJSON = `{"policy":{"mode":"auto","strategy":"balanced"},"bound_account_id":1,
"accounts":[{"id":1,"label":"ICS","state":"enabled","verified":true,"weekly_used_percent":40,"score":40,"pace":"on pace"},
{"id":2,"label":"DLS","state":"enabled","verified":true,"weekly_used_percent":10,"score":10,"pace":"expires 48"},
{"id":3,"label":"Spare","state":"enabled","verified":true,"score":null,"pace":"not counted"}],
"pace":{"verdict":"room","headline":"Room to spare: 52 points expire unused",
"line":"Room to spare: 52 points expire unused at 0.67/h; 1.1-2.7/h uses them","statusline":"pool room +0.4/h","computed_at":"2026-11-28T10:00:00.000Z"}}`

func decodePool(t *testing.T, raw string) *QuotaPool {
	t.Helper()
	var q QuotaPool
	if err := json.Unmarshal([]byte(raw), &q); err != nil {
		t.Fatal(err)
	}
	return &q
}

func TestPaceDecodesFromQuotaPoolAndAccounts(t *testing.T) {
	q := decodePool(t, roomPoolJSON)
	if q.Pace == nil || q.Pace.Verdict != "room" || q.Pace.Statusline != "pool room +0.4/h" || q.Pace.ComputedAt == "" {
		t.Fatalf("pace = %+v", q.Pace)
	}
	if q.Accounts[1].Pace != "expires 48" || q.Accounts[2].Pace != "not counted" {
		t.Fatalf("account paces = %q, %q", q.Accounts[1].Pace, q.Accounts[2].Pace)
	}
	s := FromQuotaPool(q, 1, nil, nil)
	if got := s.PaceLine(); got != "Pace: Room to spare: 52 points expire unused at 0.67/h; 1.1-2.7/h uses them" {
		t.Fatalf("pace line = %q", got)
	}
	var view View
	if err := json.Unmarshal([]byte(`{"engine":"claude","accounts":[{"id":1,"state":"enabled","verified":true,"pace":"ahead +5"}],"pace":{"verdict":"hot","line":"Too hot","headline":"h","statusline":"pool hot","computed_at":"x"}}`), &view); err != nil {
		t.Fatal(err)
	}
	if v := FromView(&view, 0); v.Pace == nil || v.Pace.Verdict != "hot" || v.Accounts[0].Pace != "ahead +5" {
		t.Fatalf("view pace = %+v", v.Pace)
	}
}

func TestPaceLineFallsBackToHeadlineAndIsEmptyWithoutPace(t *testing.T) {
	if got := (&State{Pace: &Pace{Headline: "On course"}}).PaceLine(); got != "Pace: On course" {
		t.Fatalf("headline fallback = %q", got)
	}
	for _, s := range []*State{nil, {}, {Pace: &Pace{}}} {
		if got := s.PaceLine(); got != "" {
			t.Fatalf("empty pace line = %q", got)
		}
	}
}

func TestPaceNoteOnlyForPools(t *testing.T) {
	q := decodePool(t, roomPoolJSON)
	if n := FromQuotaPool(q, 1, nil, nil).PaceNote(); n.Verdict != "room" || !strings.HasPrefix(n.Line, "Room to spare") {
		t.Fatalf("note = %+v", n)
	}
	single := &State{Accounts: []Account{account(1, nil)}, Pace: q.Pace}
	if !single.PaceNote().Empty() {
		t.Fatal("a single account shows no pace")
	}
	if !CardPace(&QuotaPool{Accounts: []Account{account(1, nil)}, Pace: q.Pace}).Empty() || CardPace(q).Verdict != "room" || !CardPace(nil).Empty() {
		t.Fatal("card pace gating")
	}
}

func TestDoctorAppendsPaceAndKeepsSeverity(t *testing.T) {
	healthy := State{BoundID: 1, Accounts: []Account{account(1, f(40)), account(8, nil)}}
	paced := healthy
	paced.Pace = &Pace{Verdict: "hot", Line: "Too hot"}
	plain, with := healthy.Doctor(95, ""), paced.withPace(paced.Doctor(95, ""))
	if with.Tone != plain.Tone || with.Hint != plain.Hint || with.Value != plain.Value+"; pace hot" {
		t.Fatalf("plain=%+v paced=%+v", plain, with)
	}
	// Severity of a failing pool is untouched.
	bad := State{Accounts: []Account{{ID: 1, State: "paused", Verified: true}, {ID: 2, State: "paused", Verified: true}}, Pace: &Pace{Verdict: "room"}}
	if got := bad.withPace(bad.Doctor(95, "")); got.Tone != terminalui.ToneFail || !strings.HasSuffix(got.Value, "; pace room") {
		t.Fatalf("failing pool = %+v", got)
	}
	// Older server: no pace, doctor value unchanged byte for byte.
	if got := healthy.withPace(healthy.Doctor(95, "")); got != plain {
		t.Fatalf("no pace changed the row: %+v vs %+v", got, plain)
	}
}

func TestCeilingTreatsResetAwareLikeExhaust(t *testing.T) {
	for _, c := range []struct {
		name string
		p    *Policy
		want int
	}{
		{"exhaust", &Policy{Mode: "auto", Strategy: "exhaust", HardCeiling: 99}, 99},
		{"reset_aware", &Policy{Mode: "auto", Strategy: "reset_aware", HardCeiling: 98}, 98},
		{"balanced", &Policy{Mode: "auto", Strategy: "balanced", HardCeiling: 99}, 95},
		{"manual reset_aware", &Policy{Mode: "manual", Strategy: "reset_aware", HardCeiling: 99}, 95},
		{"no hard ceiling", &Policy{Mode: "auto", Strategy: "reset_aware"}, 95},
		{"no policy", nil, 95},
	} {
		if got := (&State{Policy: c.p}).ceiling(95); got != c.want {
			t.Fatalf("%s: ceiling = %d, want %d", c.name, got, c.want)
		}
	}
	// A sibling at 97% has headroom under the reset_aware hard ceiling.
	s := State{BoundID: 1, Policy: &Policy{Mode: "auto", Strategy: "reset_aware", HardCeiling: 99}, Accounts: []Account{account(1, f(87)), account(8, f(97))}}
	if !s.HasHeadroom(95) {
		t.Fatal("reset_aware headroom must use the hard ceiling")
	}
}
