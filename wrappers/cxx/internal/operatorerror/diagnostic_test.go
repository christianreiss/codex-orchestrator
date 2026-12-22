package operatorerror

import (
	"context"
	"crypto/x509"
	"fmt"
	"net"
	"net/url"
	"strings"
	"syscall"
	"testing"
)

func TestOperatorDiagnostics(t *testing.T) {
	for _, test := range []struct {
		name, reason, action string
		err                  error
	}{
		{"unknown CA", "not trusted", "verified root CA", &url.Error{Op: "Get", URL: "https://api.example.test/?secret=token", Err: x509.UnknownAuthorityError{}}},
		{"expired certificate", "expired or not valid yet", "date and time", x509.CertificateInvalidError{Reason: x509.Expired}},
		{"DNS", "resolve", "DNS settings", &net.DNSError{Name: "api.example.test", IsNotFound: true}},
		{"timeout", "timed out", "server availability", context.DeadlineExceeded},
		{"disk full", "run out of space", "inodes", syscall.ENOSPC},
		{"approval", "needs approval", "Approve the pending request", HTTPResponse{Status: 423, Code: "insecure_pending", Body: "secret"}},
		{"approval denied", "was denied", "review the request", HTTPResponse{Status: 403, Code: "insecure_denied", Body: "secret"}},
		{"host IP", "source address", "Release IP binding", HTTPResponse{Status: 401, Code: "ip_mismatch", Body: "secret"}},
		{"host IP seen", "source address", "saw this host as 84.246.124.60 (IPv4)", ParseHTTPResponse(401, []byte(`{"code":"ip_mismatch","message":"secret","ip_family":"ipv4","seen_ip":"84.246.124.60"}`))},
		{"host IP roaming", "source address", "allow roaming IPs", ParseHTTPResponse(401, []byte(`{"code":"ip_mismatch","seen_ip":"2001:db8::1"}`))},
		{"host IP garbage", "source address", "not the address bound", ParseHTTPResponse(401, []byte(`{"code":"ip_mismatch","seen_ip":"secret"}`))},
		{"reverse DNS", "reverse DNS", "registered name", HTTPResponse{Status: 401, Code: "reverse_dns_failed", Body: "secret"}},
		{"disabled engine", "disabled fleet-wide", "Choose an enabled engine", HTTPResponse{Status: 403, Code: "engine_disabled", Scope: "fleet"}},
		{"runner", "credential check", "check the runner", HTTPResponse{Status: 503, Code: "runner_unavailable"}},
		{"account", "No verified subscription account", "check the engine's accounts", HTTPResponse{Status: 503, Code: "account_unavailable"}},
		{"rate limit", "rate limiting", "Wait before retrying", HTTPResponse{Status: 429}},
		{"unknown outcome", "did not receive a confirmation", "verify its result", HTTPResponse{Status: 409, Code: "communicator_outcome_unknown"}},
		{"unconfirmed timeout", "timed out", "verify its result", ParseHTTPResponse(409, []byte(`{"error":{"code":"communicator_outcome_unknown","cause":"timeout"}}`))},
		{"CLI too old", "need Claude Code 2.1.354 or newer", "Installed: 2.1.353. Run `clx update`", ParseHTTPResponse(422, []byte(`{"code":"validation_failed","message":"secret","reason":"cli_too_old","engine":"claude","required_version":"2.1.354","observed_version":"2.1.353"}`))},
		{"CLI too old after admission", "need Codex 0.177.0 or newer", "version is unknown", ParseHTTPResponse(409, []byte(`{"error":{"code":"communicator_outcome_unknown","message":"secret","reason":"cli_too_old","engine":"codex","required_version":"0.177.0","observed_version":"secret"}}`))},
		{"legacy TLS", "not trusted", "root CA", ParseHTTPResponse(503, []byte(`{"error":{"code":"communicator_unavailable","message":"x509: certificate signed by unknown authority"}}`))},
		{"legacy server refusal", "Orchestrator API is disabled", "check the API setting", ParseHTTPResponse(503, []byte(`{"error":{"code":"communicator_unavailable","message":"communicator_unavailable: communicator handshake rejected: HTTP 403 api_disabled (secret)"}}`))},
	} {
		t.Run(test.name, func(t *testing.T) {
			reason, steps := Describe(fmt.Errorf("wrapper operation: %w", test.err), "clx")
			advice := strings.Join(steps, " ")
			if !strings.Contains(reason, test.reason) || !strings.Contains(advice, test.action) || strings.Contains(reason+advice, "secret") {
				t.Fatalf("reason=%q advice=%q", reason, advice)
			}
		})
	}
}
