package claude

import (
	"fmt"
	"testing"
	"time"
)

func TestUsageAccessTokenNeedsAnUnexpiredOAuthToken(t *testing.T) {
	now := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)
	doc := func(expires time.Time) []byte {
		return []byte(fmt.Sprintf(`{"claudeAiOauth":{"accessToken":"sk-ant-oat-x","refreshToken":"r","expiresAt":%d}}`, expires.UnixMilli()))
	}
	if got := usageAccessToken(doc(now.Add(time.Hour)), now.Add(time.Minute)); got != "sk-ant-oat-x" {
		t.Fatalf("fresh token = %q", got)
	}
	if got := usageAccessToken(doc(now.Add(30*time.Second)), now.Add(time.Minute)); got != "" {
		t.Fatalf("token inside the margin = %q, want none", got)
	}
	if got := usageAccessToken([]byte(`{"api_key":"sk-ant-api"}`), now); got != "" {
		t.Fatalf("api key = %q, want none", got)
	}
	if got := usageAccessToken([]byte(`{"claudeAiOauth":{"accessToken":"x"}}`), now); got != "" {
		t.Fatalf("token without expiry = %q, want none", got)
	}
}
