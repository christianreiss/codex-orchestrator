package agentbus

import (
	"context"
	"encoding/json"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/agentportal"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNativeFailureReportsOnlyStructuredStartupEvidence(t *testing.T) {
	old := startNativeCommand
	t.Cleanup(func() { startNativeCommand = old })
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		t.Run(engine, func(t *testing.T) {
			dir := t.TempDir()
			path := filepath.Join(dir, "wrapper")
			if err := os.WriteFile(path, []byte("#!/bin/sh\nprintf '%s' '{\"stage\":\"registration\",\"code\":\"agent_messaging_lease_lost\",\"status\":409}' > \"$CXX_NATIVE_STARTUP_FAILURE_PATH\"\nprintf '%s' 'private-token-and-prompt' >&2\nexit 1\n"), 0700); err != nil {
				t.Fatal(err)
			}
			diagnosticPath := ""
			startNativeCommand = func(cmd *exec.Cmd) error {
				for _, entry := range cmd.Env {
					if strings.HasPrefix(entry, agentportal.StartupFailureEnv+"=") {
						diagnosticPath = strings.TrimPrefix(entry, agentportal.StartupFailureEnv+"=")
					}
				}
				cmd.Path, cmd.Args = path, []string{path}
				return cmd.Start()
			}
			result := (&relayClient{}).runNative(context.Background(), &config.Config{}, &relayDelivery{Target: map[string]any{"engine": engine, "cwd": dir}}, "", true)
			if !result.Started || result.Err == nil || !strings.Contains(result.Err.Error(), "startup stage=registration code=agent_messaging_lease_lost http=409") || strings.Contains(result.Err.Error(), "private-token") {
				t.Fatalf("%+v", result)
			}
			if _, err := os.Stat(diagnosticPath); !os.IsNotExist(err) {
				t.Fatal("diagnostic not cleaned", err)
			}
		})
	}
}

// A wake refused over the configured usage limit never started the engine. The
// server repeats a persistent wake after the reset only if it is told so.
func TestUsageLimitAtStartupIsReportedAsScheduleCapacity(t *testing.T) {
	old := startNativeCommand
	t.Cleanup(func() { startNativeCommand = old })
	end := time.Now().Add(2 * time.Hour).UTC().Format(time.RFC3339)
	for _, engine := range []string{"codex", "claude", "grok", "kimi"} {
		for name, tc := range map[string]struct{ record, code, retry string }{
			"limit":         {`{"stage":"account","code":"quota_emulation_limit","status":429,"retry_not_before":"` + end + `"}`, "schedule_capacity", "retry_not_before=" + end},
			"other refusal": {`{"stage":"account","code":"api_rejected","status":503}`, "native_outcome_ambiguous", ""},
		} {
			t.Run(engine+"/"+name, func(t *testing.T) {
				headlessStores(t)
				dir := t.TempDir()
				path := filepath.Join(dir, "wrapper")
				if err := os.WriteFile(path, []byte("#!/bin/sh\nprintf '%s' '"+tc.record+"' > \"$CXX_NATIVE_STARTUP_FAILURE_PATH\"\nexit 1\n"), 0700); err != nil {
					t.Fatal(err)
				}
				startNativeCommand = func(cmd *exec.Cmd) error {
					cmd.Path, cmd.Args = path, []string{path}
					return cmd.Start()
				}
				var last map[string]any
				c := &relayClient{id: "fixture", token: "fixture", baseURL: "https://relay.invalid", http: &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
					last = nil
					_ = json.NewDecoder(req.Body).Decode(&last)
					return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"status":"ok","message":{"status":"accepted"}}`)), Header: make(http.Header)}, nil
				})}}
				d := &relayDelivery{MessageID: "schedule-message", ClaimID: "claim", Kind: "schedule", Content: "continue", Target: map[string]any{"engine": engine, "address": "agent:fixture", "cwd": dir, "continuity": "native", "upstream_session_id": headlessNativeID(engine), "schedule_persistent": true}}
				err := c.processDelivery(context.Background(), map[string]*config.Config{engine: {Engine: engine}}, d)
				if err == nil {
					t.Fatal("refused launch counted as done")
				}
				retry, _ := last["error"].(string)
				if last["outcome"] != "ambiguous" || last["error_code"] != tc.code || retry != tc.retry {
					t.Fatalf("report %v after %v", last, err)
				}
			})
		}
	}
}
