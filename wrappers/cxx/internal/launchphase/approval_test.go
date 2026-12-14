package launchphase

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"strings"
	"testing"
)

func TestApprovalPoll(t *testing.T) {
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, nil))
	polled := 0
	poll := func(result bool, err error) func(context.Context) (bool, error) {
		return func(context.Context) (bool, error) { polled++; return result, err }
	}
	if resolved, refusal := ApprovalPoll(context.Background(), true, logger, poll(true, nil)); resolved || !strings.Contains(refusal, "Orchestrator console (Hosts, then this host)") || strings.Contains(refusal, "Host Detail") || polled != 0 {
		t.Fatalf("headless: %v %q polled=%d", resolved, refusal, polled)
	}
	if resolved, refusal := ApprovalPoll(context.Background(), false, logger, poll(true, nil)); !resolved || refusal != "" {
		t.Fatalf("approved: %v %q", resolved, refusal)
	}
	if resolved, _ := ApprovalPoll(context.Background(), false, logger, poll(false, context.Canceled)); resolved || strings.Contains(logs.String(), "approval poll failed") {
		t.Fatalf("cancelled poll resolved or logged: %s", logs.String())
	}
	if resolved, _ := ApprovalPoll(context.Background(), false, logger, poll(false, errors.New("boom"))); resolved || !strings.Contains(logs.String(), "approval poll failed") {
		t.Fatalf("failed poll: %s", logs.String())
	}
}
