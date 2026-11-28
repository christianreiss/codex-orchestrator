package claude

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"
)

const rejectedTestCanonicalDigest = "c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00c0ffee00"

// installRejectedTestCanonical materializes a verified canonical the way a
// bootstrap or lease write does, so the generation sidecar binds it.
func installRejectedTestCanonical(t *testing.T, digest, stamp string) {
	t.Helper()
	t.Setenv("HOME", t.TempDir())
	payload := json.RawMessage(`{"last_refresh":"` + stamp + `","claudeAiOauth":{"accessToken":"sk-ant-oat01-installed","refreshToken":"sk-ant-ort01-installed","expiresAt":1764350700000,"accountUuid":"acc-private","scopes":["user:inference"]}}`)
	if _, err := writeAuth(payload, digest, nil, false, false); err != nil {
		t.Fatalf("install canonical: %v", err)
	}
}

// clearLikeClaudeCode writes Claude Code's invalid_grant record over the
// installed login and backdates it by age.
func clearLikeClaudeCode(t *testing.T, age time.Duration) string {
	t.Helper()
	path, err := AuthPath()
	if err != nil {
		t.Fatal(err)
	}
	raw := `{"claudeAiOauth":{"accessToken":"","refreshToken":"","expiresAt":0,"refreshTokenExpiresAt":1766200000000,"accountUuid":"acc-private","organizationUuid":"org-private","scopes":["user:inference"],"subscriptionType":"max"}}`
	if err := os.WriteFile(path, []byte(raw), 0o600); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(-age)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestPendingRejectedCanonicalReportsTheInstalledGenerationOnce(t *testing.T) {
	const stamp = "2026-11-26T13:25:00.000000001Z"
	installRejectedTestCanonical(t, rejectedTestCanonicalDigest, stamp)
	clearLikeClaudeCode(t, 2*time.Minute)
	ctx := context.Background()

	got, err := PendingRejectedCanonical(ctx, time.Now())
	if err != nil || got == nil {
		t.Fatalf("pending = %+v, %v; want a report", got, err)
	}
	want := RejectedCanonical{Digest: rejectedTestCanonicalDigest, LastRefresh: stamp, AccountUUID: "acc-private", Reason: RejectedCanonicalReason}
	if *got != want {
		t.Fatalf("report = %+v, want %+v", *got, want)
	}
	// Retries before the server answers send the same report.
	if again, _ := PendingRejectedCanonical(ctx, time.Now()); again == nil || *again != want {
		t.Fatalf("retry = %+v, want the same report", again)
	}
	if err := MarkRejectedCanonicalReported(ctx, rejectedTestCanonicalDigest, time.Now()); err != nil {
		t.Fatal(err)
	}
	if after, err := PendingRejectedCanonical(ctx, time.Now()); err != nil || after != nil {
		t.Fatalf("after acknowledgement = %+v, %v; want nothing", after, err)
	}
}

func TestPendingRejectedCanonicalWaitsOutALostRefreshRace(t *testing.T) {
	installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
	clearLikeClaudeCode(t, 5*time.Second)
	if got, err := PendingRejectedCanonical(context.Background(), time.Now()); err != nil || got != nil {
		t.Fatalf("young clear = %+v, %v; want no report yet", got, err)
	}
	if got, _ := PendingRejectedCanonical(context.Background(), time.Now().Add(RejectedCanonicalReportDelay)); got == nil {
		t.Fatal("clear older than the delay was not reported")
	}
}

func TestPendingRejectedCanonicalKeepsTheFirstClearAcrossRepairs(t *testing.T) {
	const stamp = "2026-11-26T13:25:00Z"
	installRejectedTestCanonical(t, rejectedTestCanonicalDigest, stamp)
	clearLikeClaudeCode(t, 50*time.Second)
	if got, _ := PendingRejectedCanonical(context.Background(), time.Now()); got != nil {
		t.Fatal("reported before the delay")
	}
	// The next launch repairs the same canonical and Claude Code clears it
	// again at once; the clear began with the first one.
	payload := json.RawMessage(`{"last_refresh":"` + stamp + `","claudeAiOauth":{"accessToken":"sk-ant-oat01-installed","refreshToken":"sk-ant-ort01-installed","expiresAt":1764350700000,"accountUuid":"acc-private","scopes":["user:inference"]}}`)
	if _, err := writeAuth(payload, rejectedTestCanonicalDigest, nil, false, false); err != nil {
		t.Fatal(err)
	}
	clearLikeClaudeCode(t, 0)
	if got, _ := PendingRejectedCanonical(context.Background(), time.Now().Add(15*time.Second)); got == nil {
		t.Fatal("repeated clear of the same canonical restarted the delay")
	}
}

func TestPendingRejectedCanonicalIgnoresLogoutDamageAndUnboundLogins(t *testing.T) {
	future := time.Now().Add(time.Hour)
	t.Run("deleted file is a logout", func(t *testing.T) {
		installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
		path, _ := AuthPath()
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		if got, err := PendingRejectedCanonical(context.Background(), future); err != nil || got != nil {
			t.Fatalf("deleted = %+v, %v", got, err)
		}
	})
	t.Run("damaged json", func(t *testing.T) {
		installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
		path, _ := AuthPath()
		if err := os.WriteFile(path, []byte(`{"claudeAiOauth":{"accessToken":"",`), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, err := PendingRejectedCanonical(context.Background(), future); err != nil || got != nil {
			t.Fatalf("damaged = %+v, %v", got, err)
		}
	})
	t.Run("usable login", func(t *testing.T) {
		installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
		if got, err := PendingRejectedCanonical(context.Background(), future); err != nil || got != nil {
			t.Fatalf("usable = %+v, %v", got, err)
		}
	})
	t.Run("explicit logout intent", func(t *testing.T) {
		installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
		clearLikeClaudeCode(t, 2*time.Minute)
		paths, err := authFiles()
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(paths.logout, []byte(`{"previous_digest":"`+rejectedTestCanonicalDigest+`","nonce":"n"}`), 0o600); err != nil {
			t.Fatal(err)
		}
		if got, err := PendingRejectedCanonical(context.Background(), future); err != nil || got != nil {
			t.Fatalf("logout intent = %+v, %v", got, err)
		}
	})
	t.Run("clear of a login the server never bound", func(t *testing.T) {
		t.Setenv("HOME", t.TempDir())
		path, _ := AuthPath()
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		clearLikeClaudeCode(t, 2*time.Minute)
		if got, err := PendingRejectedCanonical(context.Background(), future); err != nil || got != nil {
			t.Fatalf("unbound = %+v, %v", got, err)
		}
	})
}

func TestPendingRejectedCanonicalFollowsTheGenerationInstalledLast(t *testing.T) {
	const other = "abad1deaabad1deaabad1deaabad1deaabad1deaabad1deaabad1deaabad1dea"
	installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
	clearLikeClaudeCode(t, 2*time.Minute)
	if got, _ := PendingRejectedCanonical(context.Background(), time.Now()); got == nil || got.Digest != rejectedTestCanonicalDigest {
		t.Fatalf("first report = %+v", got)
	}
	if err := MarkRejectedCanonicalReported(context.Background(), rejectedTestCanonicalDigest, time.Now()); err != nil {
		t.Fatal(err)
	}
	if got, _ := PendingRejectedCanonical(context.Background(), time.Now()); got != nil {
		t.Fatal("acknowledged canonical reported again")
	}
	// Another canonical is installed and cleared to byte-identical bytes:
	// the report names it, not the first one.
	payload := json.RawMessage(`{"last_refresh":"2026-11-27T09:00:00Z","claudeAiOauth":{"accessToken":"sk-ant-oat01-other","refreshToken":"sk-ant-ort01-other","expiresAt":1764350700000,"accountUuid":"acc-private"}}`)
	if _, err := writeAuth(payload, other, nil, false, false); err != nil {
		t.Fatal(err)
	}
	clearLikeClaudeCode(t, 2*time.Minute)
	got, err := PendingRejectedCanonical(context.Background(), time.Now())
	if err != nil || got == nil || got.Digest != other || got.LastRefresh != "2026-11-27T09:00:00Z" {
		t.Fatalf("report = %+v, %v; want the canonical installed last", got, err)
	}
}

func TestUploadReadOfADeadTokenClearKeepsTheCanonicalBinding(t *testing.T) {
	installRejectedTestCanonical(t, rejectedTestCanonicalDigest, "2026-11-26T13:25:00Z")
	clearLikeClaudeCode(t, 2*time.Minute)
	// Upload normalization refuses the clear; it must not restamp the sidecar
	// on its way out.
	if _, err := ReadAuthForUploadSnapshot(); err == nil {
		t.Fatal("dead-token clear normalized for upload")
	}
	if got, err := PendingRejectedCanonical(context.Background(), time.Now()); err != nil || got == nil || got.Digest != rejectedTestCanonicalDigest {
		t.Fatalf("report after upload read = %+v, %v", got, err)
	}
}
