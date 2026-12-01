package claude

import (
	"strings"
	"time"
)

// UsageAccessToken returns the local Claude OAuth access token when it is
// still valid for at least `margin`, for reading the account's own usage
// endpoint. It never refreshes: an expired token means no read (Claude Code
// refreshes on its next turn, and the read after that sees the new token).
// API-key logins have no subscription usage and return "".
func UsageAccessToken(margin time.Duration) string {
	raw, err := ReadAuth()
	if err != nil || len(raw) == 0 {
		return ""
	}
	return usageAccessToken(raw, time.Now().UTC().Add(margin))
}

func usageAccessToken(raw []byte, validUntil time.Time) string {
	var doc map[string]any
	if unmarshalLoose(raw, &doc) != nil {
		return ""
	}
	oauth, _ := doc["claudeAiOauth"].(map[string]any)
	token, _ := oauth["accessToken"].(string)
	token = strings.TrimSpace(token)
	if token == "" {
		return ""
	}
	expires, known := epochMillis(oauth["expiresAt"])
	if !known || !expires.After(validUntil) {
		return ""
	}
	return token
}
