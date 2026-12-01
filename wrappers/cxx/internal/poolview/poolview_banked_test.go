package poolview

import (
	"encoding/json"
	"testing"
	"time"
)

func TestBankedLineNamesTheFirstToExpire(t *testing.T) {
	var v View
	if err := json.Unmarshal([]byte(`{"engine":"claude","accounts":[{"id":4,"label":"DLS"},{"id":5,"label":"Private"}],
		"banked_resets":{"total":3,"accounts_holding":2,"next_expiry_at":"2026-12-10T08:00:00.000Z","next_expiry_account_id":4,"recommendation":"Use it on DLS between in 5 h and in 9 h: it saves about 12 h without capacity."}}`), &v); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	got := FromView(&v, 0).BankedLine(now)
	want := "Banked resets: 3 on 2 accounts · first expires: DLS in 8 d 20 h. Use it on DLS between in 5 h and in 9 h: it saves about 12 h without capacity."
	if got != want {
		t.Fatalf("BankedLine =\n%q\nwant\n%q", got, want)
	}
	if FromView(&View{}, 0).BankedLine(now) != "" {
		t.Fatal("no banked block must render nothing")
	}
}
