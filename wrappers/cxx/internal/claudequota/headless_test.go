package claudequota

import (
	"os"
	"strings"
	"testing"
)

// testdata/headless-rate-limit-event.jsonl is the line a real headless
// `claude -p --output-format stream-json --verbose` printed (native 2.1.263,
// 2026-12-15). The same account's statusline had reported seven_day 74 %
// resetting 2026-12-20T15:00:00Z, so `utilization` is a fraction.
func TestTapReadsTheRecordedRateLimitEvent(t *testing.T) {
	raw, err := os.ReadFile("testdata/headless-rate-limit-event.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	tap := &Tap{}
	// Byte-wise writes: the pipe may split a line anywhere.
	for i := range raw {
		if _, err := tap.Write(raw[i : i+1]); err != nil {
			t.Fatal(err)
		}
	}
	fiveHour, sevenDay := tap.Readings()
	if fiveHour != nil {
		t.Fatalf("five_hour = %+v, want none", fiveHour)
	}
	if sevenDay == nil || roundPercent(sevenDay.UsedPercent) != 74 || sevenDay.ResetsAt != "2026-12-20T15:00:00Z" {
		t.Fatalf("seven_day = %+v", sevenDay)
	}
	body := sourcedReportBody("headless", fiveHour, sevenDay)
	if body["source"] != "headless" {
		t.Fatalf("body = %#v", body)
	}
}

func TestTapIgnoresOtherLinesAndKeepsTheNewestReading(t *testing.T) {
	stream := strings.Join([]string{
		`{"type":"system","subtype":"init","note":"rate_limit_event"}`,
		`not json rate_limit_event`,
		`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":0.2,"resetsAt":1797778800,"unifiedWindows":{"five_hour":{"utilization":0.2,"resetsAt":1797778800},"seven_day":{"utilization":0.5,"resetsAt":1798000000}}}}`,
		`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"seven_day_opus","utilization":0.9,"resetsAt":1798000000}}`,
		`{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":0.3,"resetsAt":1797778800}}`,
	}, "\n") + "\n"
	tap := &Tap{}
	_, _ = tap.Write([]byte(stream))
	fiveHour, sevenDay := tap.Readings()
	if fiveHour == nil || roundPercent(fiveHour.UsedPercent) != 30 {
		t.Fatalf("five_hour = %+v", fiveHour)
	}
	if sevenDay == nil || roundPercent(sevenDay.UsedPercent) != 50 {
		t.Fatalf("seven_day = %+v", sevenDay)
	}
}

// A refusal names its window with status "rejected" (schema of Claude Code's
// SDKRateLimitEvent; the field names match the recorded line). The window is
// full, whatever utilization says or omits.
func TestRejectedEventMarksTheWindowFull(t *testing.T) {
	for _, line := range []string{
		`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day","resetsAt":1797778800}}`,
		`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day","resetsAt":1797778800,"utilization":0.97}}`,
	} {
		tap := &Tap{}
		_, _ = tap.Write([]byte(line)) // no trailing newline: Readings flushes it
		_, sevenDay := tap.Readings()
		if sevenDay == nil || sevenDay.UsedPercent < 100 || sevenDay.ResetsAt != "2026-12-20T15:00:00Z" {
			t.Fatalf("%s -> %+v", line, sevenDay)
		}
	}
}

func TestOversizedLinesAreSkippedWithoutLosingTheNext(t *testing.T) {
	tap := &Tap{}
	_, _ = tap.Write([]byte(strings.Repeat("x", maxEventLine+10)))
	_, _ = tap.Write([]byte("\n" + `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":0.1,"resetsAt":1797778800}}` + "\n"))
	if fiveHour, _ := tap.Readings(); fiveHour == nil {
		t.Fatal("event after an oversized line was lost")
	}
}
