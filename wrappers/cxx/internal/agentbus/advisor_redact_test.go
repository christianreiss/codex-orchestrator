package agentbus

import (
	"strings"
	"testing"
)

// Fixture secrets are assembled at run time so no scanner mistakes this file
// for a leak.
func TestRedactSecrets(t *testing.T) {
	hex := strings.Repeat("ab12", 16)
	keyLine := "MIIEowIBAAKCAQEA" + strings.Repeat("q8Zt", 12)
	pem := "-----BEGIN " + "RSA PRIVATE KEY-----\n" + keyLine + "\nabc=\n-----END " + "RSA PRIVATE KEY-----"
	for _, tc := range []struct {
		name, in, secret, keep string
	}{
		{"fleet host key", "key sk-" + "codex-" + hex + " here", "sk-codex-" + hex, "key [REDACTED] here"},
		{"anthropic oauth token", "token sk-" + "ant-oat01-" + hex, "ant-oat01", "token [REDACTED]"},
		{"xai key", "XAI=xai-" + hex, "xai-" + hex, "XAI=[REDACTED]"},
		{"github token", "push with gh" + "p_" + hex, "gh" + "p_" + hex, "push with [REDACTED]"},
		{"gitlab token", "glpat-" + hex[:20], "glpat-" + hex[:20], "[REDACTED]"},
		{"bearer header", "curl -H 'Authorization: Bearer " + hex + "'", hex, "Authorization: [REDACTED]"},
		{"bare bearer", "sent Bearer " + hex + " upstream", hex, "Bearer [REDACTED] upstream"},
		{"pem block", "before\n" + pem + "\nafter", "MIIEowIBAAKCAQEA", "before\n[REDACTED RSA PRIVATE KEY]\nafter"},
		{"cut pem block", "x " + pem[:len(pem)-40], "MIIEow", "x [REDACTED RSA PRIVATE KEY]"},
		{"escaped pem in json", `{"content":"` + strings.ReplaceAll(pem, "\n", `\n`) + `"}`, "q8Zt", `{"content":"[REDACTED RSA PRIVATE KEY]"}`},
		{"diff of a pem", "+" + strings.ReplaceAll(pem, "\n", "\n+") + "\n context", "q8Zt", "+[REDACTED RSA PRIVATE KEY]\n context"},
		{"password assignment", "password=hunter22 next", "hunter22", "password=[REDACTED] next"},
		{"json token", `{"access_token": "` + hex + `", "ok": true}`, hex, `{"access_token": "[REDACTED]", "ok": true}`},
		{"api key env", "OPENAI_API_KEY=" + hex, hex, "OPENAI_API_KEY=[REDACTED]"},
		{"url credentials", "https://user:" + "s3cretpw@example.org/x", "s3cretpw", "https://[REDACTED]@example.org/x"},
		{"jwt", "id eyJ" + "hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig_" + hex, "eyJhbGci", "id [REDACTED]"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := redactSecrets(tc.in)
			if strings.Contains(got, tc.secret) || !strings.Contains(got, tc.keep) {
				t.Fatalf("redactSecrets(%q) = %q", tc.in, got)
			}
			if again := redactSecrets(got); again != got {
				t.Fatalf("redaction is not stable: %q -> %q", got, again)
			}
		})
	}
	// Code that only names the marker keeps everything after it.
	code := "const marker = \"-----BEGIN " + "RSA PRIVATE KEY-----\"\nreturn strings.Contains(body, marker) && len(body) > 0\n"
	if got := redactSecrets(code); got != strings.Replace(code, "-----BEGIN "+"RSA PRIVATE KEY-----", "[REDACTED RSA PRIVATE KEY]", 1) {
		t.Fatalf("marker in code swallowed what followed: %q", got)
	}
	// Tool inputs are rendered by compactJSON, which escapes inner quotes.
	input := compactJSON(map[string]any{"command": `curl -d '{"token":"` + hex + `","password":"` + hex + `"}' && echo <done>`})
	if got := redactSecrets(input); strings.Contains(got, hex) || !strings.Contains(got, `&& echo <done>`) || !strings.Contains(got, `\"token\":\"[REDACTED]\"`) {
		t.Fatalf("escaped JSON secret leaked or input mangled: %s", got)
	}
	for _, plain := range []string{
		"max_tokens: 4096", "input_tokens=12", "token := strings.TrimSpace(raw)", "secret_get reads one secret",
		"git diff HEAD", "see https://example.org/a:b", "Bearer tokens are short",
	} {
		if got := redactSecrets(plain); got != plain {
			t.Fatalf("over-redacted %q -> %q", plain, got)
		}
	}
}
