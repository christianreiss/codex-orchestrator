package grok

import (
	"fmt"
	"net/http"
	"testing"

	orchestrator "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
)

func TestAuthWatchRestartsAcrossALiveSwitchAndStopsForGood(t *testing.T) {
	starts, stops := 0, 0
	w := &authWatch{start: func() func() { starts++; return func() { stops++ } }}
	w.Resume() // not paused: nothing
	w.Start()
	w.Start()
	w.Pause()
	w.Pause()
	w.Resume()
	w.Resume()
	if starts != 2 || stops != 1 {
		t.Fatalf("starts %d stops %d", starts, stops)
	}
	w.Stop()
	w.Resume()
	w.Start()
	if starts != 2 || stops != 2 {
		t.Fatalf("after stop: starts %d stops %d", starts, stops)
	}
}

func TestAnUnnamedLoginIsNotKeptForRetry(t *testing.T) {
	refused := &orchestrator.HTTPError{StatusCode: http.StatusConflict, Code: "account_identity_missing"}
	if !unnamedLogin(fmt.Errorf("upload: %w", refused)) {
		t.Fatal("identity refusal not recognised")
	}
	for _, err := range []error{&orchestrator.HTTPError{StatusCode: http.StatusConflict, Code: "account_enroll_required"}, &orchestrator.HTTPError{StatusCode: http.StatusServiceUnavailable, Code: "account_identity_missing"}, fmt.Errorf("offline")} {
		if unnamedLogin(err) {
			t.Fatalf("%v treated as an unnamed login", err)
		}
	}
}
