package agentbus

import "regexp"

// redactSecrets masks credential-shaped text in an advisor context bundle
// before it leaves the host. It is deliberately conservative: a masked
// identifier costs the advisor little, a leaked token costs a rotation. It is
// pattern based and cannot prove a bundle clean; it catches the common forms.
func redactSecrets(text string) string {
	for _, rule := range secretRules {
		text = rule.pattern.ReplaceAllString(text, rule.replacement)
	}
	return text
}

const (
	pemSeparator = `(?:\s|\\[nrt]?|[+"'-])*`
	pemHeaders   = `(?:` + pemSeparator + `(?:Proc-Type|DEK-Info):[^\n\\]*)*`
)

var secretRules = []struct {
	pattern     *regexp.Regexp
	replacement string
}{
	// A PEM private key block. Its body is only base64 and key headers between
	// separators (whitespace, escaped newlines, quotes, diff markers), so a
	// marker that code merely mentions masks nothing after it. A block whose
	// END line was cut off masks its base64 lines of 16 or more characters.
	{regexp.MustCompile(`-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----(?:` + pemHeaders + `(?:` + pemSeparator + `[A-Za-z0-9+/=]+)*` + pemSeparator + `-----END [A-Z0-9 ]*PRIVATE KEY-----|` + pemHeaders + `(?:` + pemSeparator + `[A-Za-z0-9+/=]{16,})*)`), "[REDACTED ${1}PRIVATE KEY]"},
	// Authorization and Proxy-Authorization headers, any scheme, also inside
	// JSON-escaped text.
	{regexp.MustCompile(`(?i)(\b(?:proxy-)?authorization\\?["']?\s*[:=]\s*\\?["']?)(?:(?:bearer|basic|token|bot|digest)\s+)?[^\s"',;\\]+`), "${1}[REDACTED]"},
	{regexp.MustCompile(`(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}`), "Bearer [REDACTED]"},
	// Provider and forge key formats, including this fleet's sk-codex- host keys.
	{regexp.MustCompile(`\b(?:sk-[A-Za-z0-9_-]{16,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|xai-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})`), "[REDACTED]"},
	// JSON web tokens (OAuth access and ID tokens).
	{regexp.MustCompile(`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`), "[REDACTED]"},
	// key=value, key: value and "key": "value" for secret-named keys, also
	// inside JSON-escaped text (\"token\":\"…\"), where the key name is the
	// only sign of an opaque hex token.
	{regexp.MustCompile(`(?i)(\b[a-z0-9_.-]*(?:password|passwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credentials?)\\?["']?\s*[:=]\s*\\?["']?)([^\s"',;&\\]{4,})`), "${1}[REDACTED]"},
	// Credentials in a URL.
	{regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)[^/\s:@"']+:[^/\s@"']+@`), "${1}[REDACTED]@"},
}
