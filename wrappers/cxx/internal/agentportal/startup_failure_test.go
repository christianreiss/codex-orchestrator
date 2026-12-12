package agentportal

import (
	"context"
	"errors"
	"fmt"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"os"
	"strings"
	"testing"
	"time"
)

func TestStartupFailureSanitizesAndPreservesFirstStage(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "startup")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	t.Setenv(StartupFailureEnv, file.Name())
	recordStartupFailure("registration", &PortalError{Status: 409, Code: "agent_messaging_lease_lost", Message: "private-token-and-prompt"})
	recordStartupFailure("identity", errors.New("another private result"))
	if got := ReadStartupFailure(file).String(); got != "startup stage=registration code=agent_messaging_lease_lost http=409" {
		t.Fatal(got)
	}
}

func TestStartupFailureNeverCopiesArbitraryFields(t *testing.T) {
	for _, raw := range []string{
		`{"stage":"registration","code":"secret-token","status":409}`,
		`{"stage":"private prompt","code":"failed"}`,
		`{"stage":"identity","code":"failed","status":200}`,
		strings.Repeat("x", 257),
	} {
		if got := ReadStartupFailure(strings.NewReader(raw)).String(); got != "" {
			t.Fatalf("unsafe diagnostic: %q", got)
		}
	}
	file, err := os.CreateTemp(t.TempDir(), "startup")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	t.Setenv(StartupFailureEnv, file.Name())
	recordStartupFailure("registration", &PortalError{Status: 403, Code: "secret-token", Message: "private"})
	if got := ReadStartupFailure(file).String(); got != "startup stage=registration code=api_rejected http=403" {
		t.Fatal(got)
	}
}

func TestIdentityRemovesDiagnosticCapabilityBeforeNativeLaunch(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "startup")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	t.Setenv(StartupFailureEnv, file.Name())
	runtime := &ConnectionRuntime{}
	_, err = runtime.RequireIdentity(context.Background(), &config.Config{AgentMessaging: config.AgentMessaging{Enabled: true}})
	if err == nil || os.Getenv(StartupFailureEnv) != "" {
		t.Fatal("startup diagnostic capability survived identity gate", err)
	}
	if got := ReadStartupFailure(file).String(); got != "startup stage=identity code=failed" {
		t.Fatal(got)
	}
}

func TestSuccessfulIdentityClearsTransientStartupFailure(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "startup")
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	t.Setenv(StartupFailureEnv, file.Name())
	recordStartupFailure("registration", errors.New("transient"))
	runtime := &ConnectionRuntime{}
	if _, err := runtime.RequireIdentity(context.Background(), &config.Config{}); err != nil {
		t.Fatal(err)
	}
	if got := ReadStartupFailure(file).String(); got != "" {
		t.Fatal("recovered failure remained", got)
	}
	if os.Getenv(StartupFailureEnv) != "" {
		t.Fatal("capability survived successful gate")
	}
}

func TestStartupFailurePreservesRegistrationConflictCodes(t *testing.T) {
	for _, code := range []string{"agent_name_pool_exhausted", "agent_messaging_address_busy", "agent_messaging_binding_stale", "agent_session_conflict", "session_housekeeping_busy"} {
		t.Run(code, func(t *testing.T) {
			file, err := os.CreateTemp(t.TempDir(), "startup")
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			t.Setenv(StartupFailureEnv, file.Name())
			recordStartupFailure("registration", &PortalError{Status: 409, Code: code, Message: "private-token-and-prompt"})
			if got, want := ReadStartupFailure(file).String(), "startup stage=registration code="+code+" http=409"; got != want {
				t.Fatalf("got %q, want %q", got, want)
			}
		})
	}
}

type refusedRequest struct {
	error
	response operatorerror.HTTPResponse
}

func (r refusedRequest) OperatorHTTPResponse() operatorerror.HTTPResponse { return r.response }

func TestAccountRefusalNamesTheUsageLimitAndItsEnd(t *testing.T) {
	end := time.Now().Add(3 * time.Hour).UTC().Truncate(time.Second)
	limit := func(retry string) string {
		return `{"status":"error","code":"quota_emulation_limit","message":"private text","retry_not_before":"` + retry + `"}`
	}
	for name, tc := range map[string]struct {
		status          int
		code, body      string
		want, wantRetry string
		limited         bool
	}{
		"usage limit":         {429, "quota_emulation_limit", limit(end.Format("2006-01-02T15:04:05.000Z")), "startup stage=account code=quota_emulation_limit http=429", end.Format(time.RFC3339), true},
		"limit without end":   {429, "quota_emulation_limit", limit(""), "startup stage=account code=quota_emulation_limit http=429", "", true},
		"implausible end":     {429, "quota_emulation_limit", limit("2999-01-01T00:00:00Z"), "startup stage=account code=quota_emulation_limit http=429", "", true},
		"other server answer": {503, "account_unavailable", `{}`, "startup stage=account code=api_rejected http=503", "", false},
	} {
		t.Run(name, func(t *testing.T) {
			file, err := os.CreateTemp(t.TempDir(), "startup")
			if err != nil {
				t.Fatal(err)
			}
			defer file.Close()
			t.Setenv(StartupFailureEnv, file.Name())
			RecordAccountRefusal(fmt.Errorf("assign: %w", refusedRequest{errors.New("private"), operatorerror.HTTPResponse{Status: tc.status, Code: tc.code, Body: tc.body}}))
			got := ReadStartupFailure(file)
			if got.String() != tc.want || got.RetryNotBefore != tc.wantRetry || got.UsageLimited() != tc.limited {
				t.Fatalf("%+v", got)
			}
		})
	}
	for _, raw := range []string{
		`{"stage":"identity","code":"quota_emulation_limit","status":429}`,
		`{"stage":"account","code":"api_rejected","status":429,"retry_not_before":"` + end.Format(time.RFC3339) + `"}`,
		`{"stage":"account","code":"quota_emulation_limit","status":429,"retry_not_before":"soon"}`,
	} {
		if got := ReadStartupFailure(strings.NewReader(raw)); got != (StartupFailure{}) {
			t.Fatalf("accepted %s", raw)
		}
	}
}
