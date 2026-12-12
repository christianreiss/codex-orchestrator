package agentbus

import (
	"bytes"
	"encoding/json"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
)

// nativeFailure is what the engine itself reported about a failed turn, or the
// usage limit that kept the wrapper from starting it.
type nativeFailure struct {
	Capacity       bool
	RetryNotBefore string
}

// readNativeFailure reads the typed error events of a headless run. Model text,
// command output and stderr carry the same words without meaning them.
func readNativeFailure(engine string, stdout []byte, now time.Time) nativeFailure {
	var failure nativeFailure
	for _, event := range nativeErrorEvents(engine, stdout) {
		switch status, _ := event["api_error_status"].(float64); status {
		case 429, 503, 529:
			failure.Capacity = true
		}
		raw, _ := json.Marshal(event)
		text := strings.ToLower(string(raw))
		for _, phrase := range []string{"at capacity", "rate_limit", "overloaded", "usage limit", "quota limit"} {
			failure.Capacity = failure.Capacity || strings.Contains(text, phrase)
		}
		failure.Capacity = failure.Capacity || usageLimitText(text)
		if at := scheduleRetryAt(string(raw), now); at > failure.RetryNotBefore {
			failure.RetryNotBefore = at
		}
	}
	return failure
}

// nativeErrorEvents returns the engine's error events, reduced to the fields
// the engine fills itself.
func nativeErrorEvents(engine string, stdout []byte) []map[string]any {
	var found []map[string]any
	for _, line := range bytes.Split(stdout, []byte("\n")) {
		var event map[string]any
		if json.Unmarshal(line, &event) != nil {
			continue
		}
		fields := []string{"message", "error", "retry_after_seconds", "retry_at", "reset_at"}
		kind := stringArg(event, "type")
		switch {
		case engine == config.EngineClaude:
			if failed, _ := event["is_error"].(bool); !failed {
				continue
			}
			fields = []string{"api_error_status", "errors"}
			// An API error ends the turn as a "successful" result whose text
			// is the error; with any other subtype the text may be the model's.
			if subtype := stringArg(event, "subtype"); subtype == "" || subtype == "success" {
				fields = append(fields, "result")
			}
		case engine == config.EngineCodex && kind == "turn.failed":
			// The reason the turn ended outranks errors it recovered from.
			found = nil
		case kind != "error":
			continue
		}
		reduced := map[string]any{}
		for _, field := range fields {
			if value, ok := event[field]; ok {
				reduced[field] = value
			}
		}
		found = append(found, reduced)
	}
	return found
}
