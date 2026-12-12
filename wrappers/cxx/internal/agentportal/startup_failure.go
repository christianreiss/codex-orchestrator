package agentportal

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

// StartupFailureEnv is private to the wrapper child. RequireIdentity removes it
// before provider execution; the relay retains its own open file for readback.
const StartupFailureEnv = "CXX_NATIVE_STARTUP_FAILURE_PATH"

// codeUsageLimit is the server's refusal to assign an account because its
// configured usage window is used up.
const codeUsageLimit = "quota_emulation_limit"

// StartupFailure is what a managed launch recorded about a start that ended
// before any provider process. The zero value means nothing was recorded.
type StartupFailure struct {
	Stage  string `json:"stage"`
	Code   string `json:"code"`
	Status int    `json:"status,omitempty"`
	// RetryNotBefore is the end of the used-up window (RFC 3339, UTC). Only a
	// usage limit has one.
	RetryNotBefore string `json:"retry_not_before,omitempty"`
}

// UsageLimited reports a launch refused because the configured usage limit is
// reached. No provider process has run.
func (f StartupFailure) UsageLimited() bool { return f.Code == codeUsageLimit }

func (f StartupFailure) String() string {
	switch {
	case f.Code == "":
		return ""
	case f.Status != 0:
		return fmt.Sprintf("startup stage=%s code=%s http=%d", f.Stage, f.Code, f.Status)
	}
	return fmt.Sprintf("startup stage=%s code=%s", f.Stage, f.Code)
}

func validStartupFailure(f StartupFailure) bool {
	switch f.Stage {
	case "account", "registration", "connection", "identity":
	default:
		return false
	}
	if f.UsageLimited() && f.Stage != "account" {
		return false
	}
	if f.RetryNotBefore != "" {
		if at, err := time.Parse(time.RFC3339, f.RetryNotBefore); !f.UsageLimited() || err != nil || at.After(time.Now().AddDate(1, 0, 0)) {
			return false
		}
	}
	switch f.Code {
	case "failed", "api_rejected", "agent_messaging_lease_lost", "agent_session_finished", "agent_identity_conflict",
		"agent_name_pool_exhausted", "agent_messaging_address_busy", "agent_messaging_binding_stale",
		"agent_session_conflict", "session_housekeeping_busy", codeUsageLimit:
	default:
		return false
	}
	return f.Status == 0 || (f.Status >= 400 && f.Status <= 599)
}

// RecordAccountRefusal notes that this launch ends because no account was
// assigned to it. Call it only where the launch is given up.
func RecordAccountRefusal(err error) { recordStartupFailure("account", err) }

func recordStartupFailure(stage string, err error) {
	if err == nil {
		return
	}
	path := os.Getenv(StartupFailureEnv)
	if path == "" {
		return
	}
	f := StartupFailure{Stage: stage, Code: "failed"}
	var apiErr *PortalError
	if errors.As(err, &apiErr) {
		f.Status, f.Code = apiErr.Status, "api_rejected"
		switch apiErr.Code {
		case "agent_messaging_lease_lost", "agent_session_finished", "agent_identity_conflict",
			"agent_name_pool_exhausted", "agent_messaging_address_busy", "agent_messaging_binding_stale",
			"agent_session_conflict", "session_housekeeping_busy":
			f.Code = apiErr.Code
		}
	}
	var refusal interface {
		OperatorHTTPResponse() operatorerror.HTTPResponse
	}
	if stage == "account" && errors.As(err, &refusal) {
		response := refusal.OperatorHTTPResponse()
		f.Status, f.Code = response.Status, "api_rejected"
		if response.Code == codeUsageLimit {
			f.Code, f.RetryNotBefore = codeUsageLimit, usageLimitEnd(response.Body)
		}
	}
	if !validStartupFailure(f) {
		return
	}
	// The relay creates this private file. Never create a caller-selected path,
	// overwrite an existing record, or copy free-form error messages into it.
	file, openErr := os.OpenFile(path, os.O_WRONLY, 0)
	if openErr != nil {
		return
	}
	defer file.Close()
	stat, statErr := file.Stat()
	if statErr != nil || !stat.Mode().IsRegular() || stat.Mode().Perm() != 0600 || stat.Size() != 0 {
		return
	}
	_ = json.NewEncoder(file).Encode(f)
}

// usageLimitEnd reads when the refused window ends, "" when the answer does not
// say so in a usable form.
func usageLimitEnd(body string) string {
	var answer struct {
		RetryNotBefore string `json:"retry_not_before"`
	}
	if json.Unmarshal([]byte(body), &answer) != nil {
		return ""
	}
	at, err := time.Parse(time.RFC3339, answer.RetryNotBefore)
	if err != nil || at.After(time.Now().AddDate(1, 0, 0)) {
		return ""
	}
	return at.UTC().Format(time.RFC3339)
}

// Successful identity confirmation supersedes any transient startup failure.
func clearStartupFailure() {
	file, err := os.OpenFile(os.Getenv(StartupFailureEnv), os.O_WRONLY, 0)
	if err != nil {
		return
	}
	defer file.Close()
	stat, err := file.Stat()
	if err == nil && stat.Mode().IsRegular() && stat.Mode().Perm() == 0600 {
		_ = file.Truncate(0)
	}
}

// ReadStartupFailure accepts only bounded, enumerated diagnostic fields. It is
// evidence for operators, never permission to retry a possibly started child.
func ReadStartupFailure(reader io.Reader) StartupFailure {
	var f StartupFailure
	raw, err := io.ReadAll(io.LimitReader(reader, 257))
	if err != nil || len(raw) > 256 || json.Unmarshal(raw, &f) != nil || !validStartupFailure(f) {
		return StartupFailure{}
	}
	return f
}
