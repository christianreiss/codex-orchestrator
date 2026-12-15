package summary

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/orchestrator"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/ui"
)

func TestBuildHidesOlderCodexTargetWhenExactIsFalse(t *testing.T) {
	withCodexVersion(t, "0.130.0")
	target := "0.129.0"
	got := Build(context.Background(), Inputs{
		Auth: &orchestrator.AuthRetrieveResponse{
			Versions: &orchestrator.VersionSummary{
				ClientVersion:             &target,
				ClientVersionEnforceExact: false,
			},
		},
	})

	if got.CodexTarget != "" {
		t.Fatalf("CodexTarget = %q, want empty", got.CodexTarget)
	}
	if got.CodexTone != ui.ToneOK {
		t.Fatalf("CodexTone = %q, want ok", got.CodexTone)
	}
}

func TestBuildShowsNewerCodexTargetWhenExactIsFalse(t *testing.T) {
	withCodexVersion(t, "0.129.0")
	target := "0.130.0"
	got := Build(context.Background(), Inputs{
		Auth: &orchestrator.AuthRetrieveResponse{
			Versions: &orchestrator.VersionSummary{
				ClientVersion:             &target,
				ClientVersionEnforceExact: false,
			},
		},
	})

	// An update installs itself: information, not a warning.
	if got.CodexTarget != target {
		t.Fatalf("CodexTarget = %q, want %q", got.CodexTarget, target)
	}
	if got.CodexTone != ui.ToneDim || ui.Verdict(got) == ui.ToneWarn {
		t.Fatalf("CodexTone = %q verdict %q, want dim and no warning", got.CodexTone, ui.Verdict(got))
	}
}

func TestBuildShowsOlderCodexTargetWhenExactIsTrue(t *testing.T) {
	withCodexVersion(t, "0.130.0")
	target := "0.129.0"
	got := Build(context.Background(), Inputs{
		Auth: &orchestrator.AuthRetrieveResponse{
			Versions: &orchestrator.VersionSummary{
				ClientVersion:             &target,
				ClientVersionEnforceExact: true,
			},
		},
	})

	// An update installs itself: information, not a warning.
	if got.CodexTarget != target {
		t.Fatalf("CodexTarget = %q, want %q", got.CodexTarget, target)
	}
	if got.CodexTone != ui.ToneDim || ui.Verdict(got) == ui.ToneWarn {
		t.Fatalf("CodexTone = %q verdict %q, want dim and no warning", got.CodexTone, ui.Verdict(got))
	}
}

func TestBuildMarksUnknownVersionsAsInformation(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	t.Setenv("CDX_CODEX_BIN", filepath.Join(t.TempDir(), "missing-codex"))
	got := Build(context.Background(), Inputs{
		Auth: &orchestrator.AuthRetrieveResponse{Status: "valid"},
	})
	if got.CodexTone != ui.ToneDim || got.WrapperTone != ui.ToneDim || ui.Verdict(got) != ui.ToneOK {
		t.Fatalf("unknown versions: codex=%q wrapper=%q verdict=%q, want dim, dim, ready", got.CodexTone, got.WrapperTone, ui.Verdict(got))
	}
}

// Near the limit resets by itself: shown, never a warning (operator rule).
func TestBuildKeepsHighQuotaAsInformation(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 95, 100
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.44",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status: "valid", QuotaLimitPercent: &limit,
			ChatGPT: &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
		},
	})
	// The row shows the facts; the sentence is for compact output only (T-3).
	if got.QuotaHot == "" || got.QuotaWarn != "" || ui.Verdict(got) != ui.ToneOK {
		t.Fatalf("high quota: hot=%q warn=%q verdict=%q, want the notice and Ready", got.QuotaHot, got.QuotaWarn, ui.Verdict(got))
	}
}

func TestBuildKeepsAdvisoryQuotaOverageLaunchable(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 100, 95
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.44",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status: "valid", QuotaLimitPercent: &limit,
			ChatGPT: &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
		},
	})
	if got.QuotaBlock != "" || got.QuotaHot == "" || ui.Verdict(got) != ui.ToneOK {
		t.Fatalf("advisory overage was not reclassified: block=%q hot=%q verdict=%q", got.QuotaBlock, got.QuotaHot, ui.Verdict(got))
	}
}

func TestBuildAdvisoryQuotaNeverDowngradesFailure(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 100, 95
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.44",
		AuthErr:        errors.New("sync exploded"),
		Auth: &orchestrator.AuthRetrieveResponse{
			Status: "valid", QuotaLimitPercent: &limit,
			ChatGPT: &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
		},
	})
	if got.QuotaBlock != "" || got.QuotaHot == "" || got.ResultTone != ui.ToneFail || got.ResultLabel != "Sync failed: sync exploded." {
		t.Fatalf("advisory quota hid failure: block=%q hot=%q result=%q label=%q", got.QuotaBlock, got.QuotaHot, got.ResultTone, got.ResultLabel)
	}
}

func TestBuildHealthFailureOutranksQuotaWarning(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 90, 95
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.44",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status: "invalid", QuotaLimitPercent: &limit,
			ChatGPT: &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
		},
	})
	if got.QuotaHot == "" || ui.Verdict(got) != ui.ToneFail {
		t.Fatalf("health failure did not outrank quota warning: hot=%q verdict=%q", got.QuotaHot, ui.Verdict(got))
	}
}

func TestBuildRetainsHardQuotaBlock(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 100, 95
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.44",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status: "valid", QuotaHardFail: true, QuotaLimitPercent: &limit,
			ChatGPT: &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
		},
	})
	if got.QuotaBlock == "" || got.ResultTone != ui.ToneFail {
		t.Fatalf("hard overage was not retained: block=%q result=%q", got.QuotaBlock, got.ResultTone)
	}
}

func TestBuildAuthToneReflectsWhetherCanonicalAuthWasApplied(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	for _, tc := range []struct {
		name       string
		authSynced bool
		wantTone   ui.Tone
		wantResult ui.Tone
	}{
		// Refreshed on the next run: information.
		{name: "pending local write", wantTone: ui.ToneDim, wantResult: ui.ToneOK},
		{name: "written this run", authSynced: true, wantTone: ui.ToneOK, wantResult: ui.ToneOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Build(context.Background(), Inputs{
				WrapperVersion: "0.6.44",
				Auth:           &orchestrator.AuthRetrieveResponse{Status: "outdated"},
				AuthSynced:     tc.authSynced,
			})
			var authDot *ui.HealthDot
			for i := range got.Dots {
				if got.Dots[i].Name == "auth" {
					authDot = &got.Dots[i]
				}
			}
			if authDot == nil || authDot.Tone != tc.wantTone || authDot.Updated != tc.authSynced || ui.Verdict(got) != tc.wantResult {
				t.Fatalf("auth/result state = dot=%+v verdict=%q, want tone=%q updated=%t verdict=%q", authDot, ui.Verdict(got), tc.wantTone, tc.authSynced, tc.wantResult)
			}
		})
	}
}

func TestBuildStatusOnlyHidesUnprobedResourceHealth(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	runner := "ok"
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.44",
		Auth:           &orchestrator.AuthRetrieveResponse{Status: "valid", Versions: &orchestrator.VersionSummary{RunnerState: &runner}},
		StatusOnly:     true,
	})
	for _, dot := range got.Dots {
		if dot.Name == "skills" || dot.Name == "config" {
			t.Fatalf("status presented unprobed resource as healthy: %+v", got.Dots)
		}
	}
	if len(got.Dots) != 2 {
		t.Fatalf("status health dots = %+v, want api/auth", got.Dots)
	}
	if got.ResultLabel != "API and auth checks passed." {
		t.Fatalf("status verdict overclaims scope: %q", got.ResultLabel)
	}
}

func TestBuildFallsBackToLocalCodexPreferencesPerField(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	home := t.TempDir()
	t.Setenv("HOME", home)
	if err := os.MkdirAll(filepath.Join(home, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, ".codex", "config.toml"), []byte("model = \"local-model\"\nmodel_reasoning_effort = \"local-effort\"\n"), 0o600); err != nil {
		t.Fatal(err)
	}

	modelOverride := "wrapper-model"
	got := Build(context.Background(), Inputs{
		Config: &config.Config{EngineOptions: config.EngineOptions{ModelOverride: &modelOverride}},
		Auth: &orchestrator.AuthRetrieveResponse{Status: "valid", Host: &orchestrator.HostInfo{
			ReasoningEffort: "host-effort",
		}, ChatGPT: &orchestrator.ChatGPTQuota{ActiveLane: "normal"}},
	})
	if got.Model != "wrapper-model" || got.Effort != "host-effort" {
		t.Fatalf("override precedence = model %q effort %q", got.Model, got.Effort)
	}

	got = Build(context.Background(), Inputs{Auth: &orchestrator.AuthRetrieveResponse{Status: "valid"}})
	if got.Model != "local-model" || got.Effort != "local-effort" {
		t.Fatalf("local fallback = model %q effort %q", got.Model, got.Effort)
	}
}

func TestBuildIgnoresRetiredSparkLanePreference(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	t.Setenv("HOME", t.TempDir())
	auth := &orchestrator.AuthRetrieveResponse{Status: "valid", Host: &orchestrator.HostInfo{
		LanePreference:  "spark",
		ReasoningEffort: "ultra",
	}}
	// A stale stored `spark` preference launches no lane model and injects no
	// effort: the configured effort shows through.
	got := Build(context.Background(), Inputs{Auth: auth})
	if strings.Contains(got.Model, "spark") || got.Effort != "ultra" {
		t.Fatalf("retired spark lane context = model %q effort %q", got.Model, got.Effort)
	}

	got = Build(context.Background(), Inputs{Auth: auth, LaunchArgs: []string{"--profile", "work"}})
	if got.Model != "profile:work" || got.Effort != "ultra" {
		t.Fatalf("explicit profile context = model %q effort %q", got.Model, got.Effort)
	}
}

func TestBuildResourceSyncHealthIsTruthful(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	for _, tc := range []struct {
		name        string
		state       ResourceSync
		concurrent  bool
		wantTone    ui.Tone
		wantUpdated bool
		wantResult  ui.Tone
	}{
		{name: "successful unchanged", state: ResourceSync{Checked: true}, wantTone: ui.ToneOK, wantResult: ui.ToneOK},
		{name: "successful updated", state: ResourceSync{Checked: true, Updated: true}, wantTone: ui.ToneOK, wantUpdated: true, wantResult: ui.ToneOK},
		// Retried on the next run: information with its note, never a warning.
		{name: "best effort failure", state: ResourceSync{Checked: true, Err: errors.New("write failed")}, wantTone: ui.ToneDim, wantResult: ui.ToneOK},
		{name: "concurrent not attempted", concurrent: true, wantTone: ui.ToneDim, wantResult: ui.ToneOK},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := Build(context.Background(), Inputs{
				WrapperVersion: "0.6.44",
				Auth:           &orchestrator.AuthRetrieveResponse{Status: "valid"},
				Concurrent:     tc.concurrent,
				SkillsSync:     tc.state,
				ConfigSync:     tc.state,
			})
			for _, name := range []string{"skills", "config"} {
				var found *ui.HealthDot
				for i := range got.Dots {
					if got.Dots[i].Name == name {
						found = &got.Dots[i]
					}
				}
				if found == nil || found.Tone != tc.wantTone || found.Updated != tc.wantUpdated {
					t.Fatalf("%s dot = %+v, want tone=%q updated=%t", name, found, tc.wantTone, tc.wantUpdated)
				}
			}
			if ui.Verdict(got) != tc.wantResult {
				t.Fatalf("verdict = %q (%q), want %q", ui.Verdict(got), got.ResultLabel, tc.wantResult)
			}
			if tc.state.Err != nil && (got.Dots[2].Note != "retries" || ui.Verdict(got) != ui.ToneOK) {
				t.Fatalf("failed sync = %+v verdict %q, want the retries note and Ready", got.Dots, ui.Verdict(got))
			}
		})
	}
}

func TestBuildClassifiesQuotaProjectionTone(t *testing.T) {
	limit := 95
	for _, tc := range []struct {
		name       string
		used       int
		limitSec   int64
		resetAfter int64
		want       ui.Tone
	}{
		{name: "benign", used: 20, limitSec: 18_000, resetAfter: 9_000, want: ui.ToneDim},
		{name: "crosses limit", used: 50, limitSec: 18_000, resetAfter: 14_400, want: ui.ToneFail},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rows, _, _, _ := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
				QuotaLimitPercent: &limit,
				ChatGPT: &orchestrator.ChatGPTQuota{
					PrimaryUsed:       &tc.used,
					PrimaryLimitSec:   &tc.limitSec,
					PrimaryResetAfter: &tc.resetAfter,
				},
			}, false)
			if len(rows) != 1 || rows[0].Projection == "" || rows[0].ProjectionTone != tc.want {
				t.Fatalf("projection row = %+v, want one row with tone %q", rows, tc.want)
			}
		})
	}
}

func TestBuildQuotaDerivesLabelsFromProviderWindowDuration(t *testing.T) {
	used := 23
	limitSeconds := int64(7 * 24 * 60 * 60)
	resetAfter := int64(5 * 24 * 60 * 60)
	rows, _, _, _ := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		ChatGPT: &orchestrator.ChatGPTQuota{
			PrimaryUsed:       &used,
			PrimaryLimitSec:   &limitSeconds,
			PrimaryResetAfter: &resetAfter,
		},
	}, false)
	if len(rows) != 1 || rows[0].Label != "weekly" || rows[0].WindowDuration != 168*time.Hour {
		t.Fatalf("quota rows = %+v, want provider-derived weekly label", rows)
	}
}

func TestBuildQuotaPreservesMeasuredZeroPercent(t *testing.T) {
	used := 0
	limitSeconds := int64(5 * 60 * 60)
	rows, _, _, _ := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		ChatGPT: &orchestrator.ChatGPTQuota{PrimaryUsed: &used, PrimaryLimitSec: &limitSeconds},
	}, false)
	if len(rows) != 1 || rows[0].Used != 0 || rows[0].Label != "5h" {
		t.Fatalf("zero-percent quota row was hidden: %+v", rows)
	}
}

func TestBuildQuotaUnknownResetNeverClaimsImminentReset(t *testing.T) {
	used, limit := 95, 100
	_, _, warn, _ := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		QuotaLimitPercent: &limit,
		ChatGPT:           &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
	}, false)
	if warn != "5-hour quota high (95% used; reset unknown)" {
		t.Fatalf("quota warning = %q", warn)
	}

	used = 100
	_, _, _, block := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		QuotaLimitPercent: &limit,
		ChatGPT:           &orchestrator.ChatGPTQuota{PrimaryUsed: &used},
	}, false)
	if block != "5-hour quota reached (100% used; reset unknown)" {
		t.Fatalf("quota block = %q", block)
	}
}

func TestBuildQuotaKnownResetKeepsCountdown(t *testing.T) {
	used, limit := 95, 100
	resetAfter := int64(2 * 60 * 60)
	_, _, warn, _ := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		QuotaLimitPercent: &limit,
		ChatGPT: &orchestrator.ChatGPTQuota{
			PrimaryUsed:       &used,
			PrimaryResetAfter: &resetAfter,
		},
	}, false)
	if warn != "5-hour quota high (95% used; resets in 2h)" {
		t.Fatalf("quota warning = %q", warn)
	}
}

func TestBuildQuotaProviderDeniedWithoutPercentageBlocksActiveLane(t *testing.T) {
	allowed := false
	_, _, _, block := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		Host:    &orchestrator.HostInfo{LanePreference: "normal"},
		ChatGPT: &orchestrator.ChatGPTQuota{RateAllowed: &allowed},
	}, false)
	if block != "normal lane quota reached (provider reported limit)" {
		t.Fatalf("provider block = %q", block)
	}
}

func TestBuildQuotaProviderRateLimitedStatusBlocksWithoutPercentage(t *testing.T) {
	_, _, _, block := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		Host:    &orchestrator.HostInfo{LanePreference: "normal"},
		ChatGPT: &orchestrator.ChatGPTQuota{Status: "rate_limited"},
	}, false)
	if block != "normal lane quota reached (provider reported limit)" {
		t.Fatalf("rate-limited provider block = %q", block)
	}
}

func TestBuildPromotesActiveForecastToAdvisoryOutcome(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 50, 95
	limitSeconds, resetAfter := int64(5*60*60), int64(4*60*60)
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.45",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status:            "valid",
			QuotaLimitPercent: &limit,
			Host:              &orchestrator.HostInfo{LanePreference: "normal", Secure: true},
			ChatGPT: &orchestrator.ChatGPTQuota{
				PrimaryUsed:       &used,
				PrimaryLimitSec:   &limitSeconds,
				PrimaryResetAfter: &resetAfter,
			},
		},
	})
	// A forecast is advisory information: the row carries it, the verdict
	// stays Ready.
	if ui.Verdict(got) != ui.ToneOK || got.QuotaBlock != "" {
		t.Fatalf("forecast is not information: verdict=%q block=%q", ui.Verdict(got), got.QuotaBlock)
	}
	// The forecast is stated exactly twice: the lane row carries the numbers,
	// the footer carries the outcome. No prose warn line restating either.
	if got.QuotaWarn != "" {
		t.Fatalf("forecast warn duplicated the row and footer: warn=%q", got.QuotaWarn)
	}
	if len(got.QuotaRows) != 1 || got.QuotaRows[0].Projection == "" || got.QuotaRows[0].ProjectionTone != ui.ToneFail {
		t.Fatalf("forecast detail missing from the quota row: %+v", got.QuotaRows)
	}
}

func TestBuildDoesNotAlarmOnNearFreshQuotaWindow(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	used, limit := 1, 95
	limitSeconds, resetAfter := int64(5*60*60), int64(5*60*60-1)
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.45",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status:            "valid",
			QuotaLimitPercent: &limit,
			Host:              &orchestrator.HostInfo{LanePreference: "normal", Secure: true},
			ChatGPT: &orchestrator.ChatGPTQuota{
				PrimaryUsed:       &used,
				PrimaryLimitSec:   &limitSeconds,
				PrimaryResetAfter: &resetAfter,
			},
		},
	})
	if got.ResultTone != ui.ToneOK || got.QuotaWarn != "" || len(got.QuotaRows) != 1 || got.QuotaRows[0].Projection != "" {
		t.Fatalf("near-fresh quota produced a false alarm: %+v", got)
	}
}

func TestBuildQuotaUnavailableAndStaleTelemetryWarn(t *testing.T) {
	for _, tc := range []struct {
		name string
		q    orchestrator.ChatGPTQuota
		want string
	}{
		{name: "unavailable", q: orchestrator.ChatGPTQuota{Status: "unavailable"}, want: "ChatGPT quota telemetry unavailable"},
		{name: "stale", q: orchestrator.ChatGPTQuota{Status: "ok", FetchedAt: time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)}, want: "ChatGPT quota telemetry is stale"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, warn, _, _ := buildQuotaFor(&orchestrator.AuthRetrieveResponse{ChatGPT: &tc.q}, false)
			if warn != tc.want {
				t.Fatalf("telemetry warning = %q, want %q", warn, tc.want)
			}
		})
	}
}

func TestStaleQuotaTelemetryNeverGatesLaunch(t *testing.T) {
	used, limit := 100, 95
	allowed := false
	limitSeconds, resetAfter := int64(5*60*60), int64(4*60*60)
	stale := time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)
	rows, warn, _, block := buildQuotaFor(&orchestrator.AuthRetrieveResponse{
		QuotaLimitPercent: &limit,
		Host:              &orchestrator.HostInfo{LanePreference: "normal"},
		ChatGPT: &orchestrator.ChatGPTQuota{
			Status:            "ok",
			RateAllowed:       &allowed,
			PrimaryUsed:       &used,
			PrimaryLimitSec:   &limitSeconds,
			PrimaryResetAfter: &resetAfter,
			FetchedAt:         stale,
		},
	}, false)
	if len(rows) != 1 || rows[0].Projection != "" {
		t.Fatalf("stale rows/projection = %+v", rows)
	}
	if warn != "ChatGPT quota telemetry is stale" || block != "" {
		t.Fatalf("stale quota outcome = warn %q, block %q", warn, block)
	}

	withCodexVersion(t, "0.144.1")
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.45",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status:            "valid",
			QuotaHardFail:     true,
			QuotaLimitPercent: &limit,
			Host:              &orchestrator.HostInfo{Secure: true, LanePreference: "normal"},
			ChatGPT: &orchestrator.ChatGPTQuota{
				Status: "ok", RateAllowed: &allowed, PrimaryUsed: &used,
				PrimaryLimitSec: &limitSeconds, PrimaryResetAfter: &resetAfter, FetchedAt: stale,
			},
		},
	})
	if ui.Verdict(got) != ui.ToneOK || got.QuotaBlock != "" || got.QuotaWarn == "" {
		t.Fatalf("stale hard-fail state = verdict %q, block %q, note %q", ui.Verdict(got), got.QuotaBlock, got.QuotaWarn)
	}
}

func TestQuotaTelemetryWarningDoesNotClaimUsageIsHigh(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	got := Build(context.Background(), Inputs{
		WrapperVersion: "0.6.45",
		Auth: &orchestrator.AuthRetrieveResponse{
			Status:  "valid",
			Host:    &orchestrator.HostInfo{Secure: true},
			ChatGPT: &orchestrator.ChatGPTQuota{Status: "unavailable"},
		},
	})
	if ui.Verdict(got) != ui.ToneOK || got.QuotaWarn == "" {
		t.Fatalf("telemetry outcome = %q %q", ui.Verdict(got), got.QuotaWarn)
	}
	if strings.Contains(strings.ToLower(got.ResultLabel), "approach") {
		t.Fatalf("telemetry failure falsely claimed high usage: %q", got.ResultLabel)
	}
}

// runner_state is the fleet's credential verdict, which a host user cannot
// fix: no dot, no warning, whatever the server sends (null on a fresh install).
func TestBuildShowsNoRunnerDotForAnyCredentialVerdict(t *testing.T) {
	withCodexVersion(t, "0.144.1")
	for _, state := range []*string{nil, ptr(""), ptr("ok"), ptr("fail"), ptr("stale"), ptr("future-state")} {
		got := Build(context.Background(), Inputs{
			WrapperVersion: "0.6.45",
			Auth: &orchestrator.AuthRetrieveResponse{
				Status: "valid", VerificationState: "verified",
				Host:     &orchestrator.HostInfo{Secure: true},
				Versions: &orchestrator.VersionSummary{RunnerState: state},
			},
		})
		for _, dot := range got.Dots {
			if dot.Name == "runner" {
				t.Fatalf("runner_state %v rendered a dot: %+v", state, got.Dots)
			}
		}
		if ui.Verdict(got) != ui.ToneOK {
			t.Fatalf("runner_state %v raised the verdict to %q", state, ui.Verdict(got))
		}
	}
}

func ptr(s string) *string { return &s }

func withCodexVersion(t *testing.T, version string) {
	t.Helper()
	dir := t.TempDir()
	home := filepath.Join(dir, "home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "codex")
	if err := os.WriteFile(path, []byte("#!/bin/sh\necho '"+version+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", home)
	t.Setenv("CDX_CODEX_BIN", path)
}

func TestQuotaProjectionNoteShowsPercentAtReset(t *testing.T) {
	got := quotaProjectionNoteAt(24, int64(5*3600), int64(2*3600+27*60), int64(2*3600+27*60))
	if got != "~47% at reset" {
		t.Fatalf("quotaProjectionNoteAt() = %q, want %q", got, "~47% at reset")
	}
}

func TestQuotaProjectionNoteKeepsTimeToFullWhenCrossingLimit(t *testing.T) {
	got := quotaProjectionNoteAt(50, int64(5*3600), int64(4*3600), int64(4*3600))
	if got != "~250% at reset; 100% in 1h" {
		t.Fatalf("quotaProjectionNoteAt() = %q, want %q", got, "~250% at reset; 100% in 1h")
	}
}

func TestQuotaProjectionNoteSkipsFreshWindow(t *testing.T) {
	if got := quotaProjectionNoteAt(5, int64(5*3600), int64(5*3600), int64(5*3600)); got != "" {
		t.Fatalf("quotaProjectionNoteAt() = %q, want empty", got)
	}
	if got := quotaProjectionNoteAt(1, int64(5*3600), int64(5*3600)-1, int64(5*3600)-1); got != "" {
		t.Fatalf("near-fresh quotaProjectionNoteAt() = %q, want empty", got)
	}
}
