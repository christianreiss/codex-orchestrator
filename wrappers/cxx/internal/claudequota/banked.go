package claudequota

// Banked usage-limit resets ("Resets" on claude.ai, `/limit-reset` in Claude
// Code). Anthropic serves them as the `cedar_ember` block of its OAuth usage
// endpoint, and only to a caller that presents itself as Claude Code >=
// 2.1.280. While a clx session runs, this reader asks once two minutes after
// launch and then hourly (host-wide at most once an hour per account), and
// reports the block to the orchestrator (`POST /claude/banked-resets/report`),
// so every account somebody works on is current within minutes.
//
// The grant `id` is the handle that spends a reset, so it never leaves this
// host: it is replaced by `sha256:<hex>` before the report, and only the
// fields the orchestrator reads are forwarded. The access token is the
// session's own and is never refreshed here; an expired one skips the read.

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/claude"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/orchestrator"
)

// BankedUsageURL is the usage endpoint with the banked-reset block requested
// and the spend block skipped.
const BankedUsageURL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1"

const (
	bankedFirstRead    = 2 * time.Minute
	bankedReadInterval = time.Hour
	// bankedRetry follows a failed attempt (fetch, report, no token, repair
	// pending): an hour of silence per failure would hide a host's accounts.
	bankedRetry   = 10 * time.Minute
	bankedTimeout = 10 * time.Second
	// The token must outlive the request comfortably.
	bankedTokenMargin = time.Minute
	// Used when the local Claude Code version cannot be read; a published
	// release at the time of writing (the server's fallback is the same).
	bankedFallbackCLI = "2.1.333"
)

var bankedTopFields = []string{"eligible", "ineligible_reason", "at_limit", "exhausted", "weekly_resets_at", "cooldown_until"}
var bankedGrantFields = []string{
	"label", "resets_total", "resets_left", "starts_at", "ends_at", "clears", "type", "gives_back_weekly",
	"paused", "usable_now", "use_requires_limit", "percent_used", "unavailable_reason",
}

// GrantKey is the stable, non-spendable name of a grant id:
// `sha256:<lower-case hex>`. The orchestrator stores the hex part; its
// TypeScript twin and this function share one test vector.
func GrantKey(id string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(id)))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// SanitizeCedarEmber keeps only the fields the orchestrator reads and
// replaces every grant id by its GrantKey. Nil when there is no block.
func SanitizeCedarEmber(block map[string]any) map[string]any {
	if block == nil {
		return nil
	}
	out := map[string]any{}
	for _, key := range bankedTopFields {
		if v, ok := block[key]; ok {
			out[key] = v
		}
	}
	raw, supplied := block["grants"].([]any)
	complete := supplied && len(raw) <= 64
	if len(raw) > 64 {
		raw = raw[:64]
	}
	grants := make([]any, 0, len(raw))
	for _, item := range raw {
		g, ok := item.(map[string]any)
		if !ok {
			complete = false
			continue
		}
		id, _ := g["id"].(string)
		if strings.TrimSpace(id) == "" {
			complete = false
			continue
		}
		clean := map[string]any{"id": GrantKey(id)}
		for _, key := range bankedGrantFields {
			if v, ok := g[key]; ok {
				clean[key] = v
			}
		}
		grants = append(grants, clean)
	}
	out["grants"] = grants
	if eligible, _ := block["eligible"].(bool); eligible && !complete {
		out["grants_complete"] = false
	}
	return out
}

// ClaudeCLIUserAgent is the User-Agent the endpoint requires before it serves
// the block.
func ClaudeCLIUserAgent(version string) string {
	version = strings.TrimSpace(version)
	if !cliVersionUsable(version) {
		version = bankedFallbackCLI
	}
	return fmt.Sprintf("claude-cli/%s (external, cli)", version)
}

func cliVersionUsable(v string) bool {
	parts := strings.SplitN(strings.SplitN(v, "-", 2)[0], ".", 3)
	if len(parts) != 3 {
		return false
	}
	for _, p := range parts {
		if _, err := strconv.Atoi(p); err != nil {
			return false
		}
	}
	return true
}

// FetchCedarEmber asks the usage endpoint and returns its `cedar_ember` block
// (nil, nil when the answer has none).
func FetchCedarEmber(ctx context.Context, client *http.Client, url, token, userAgent string) (map[string]any, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("anthropic-beta", "oauth-2025-04-20")
	req.Header.Set("User-Agent", userAgent)
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("usage endpoint answered %d", resp.StatusCode)
	}
	var doc struct {
		CedarEmber map[string]any `json:"cedar_ember"`
	}
	if err := json.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	return doc.CedarEmber, nil
}

type bankedState struct {
	CheckedAt time.Time `json:"checked_at"`
}

func bankedStatePath(account int64) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	name := "banked-resets.json"
	if account > 0 {
		name = fmt.Sprintf("banked-resets-%d.json", account)
	}
	return filepath.Join(home, ".clx", "state", name), nil
}

// bankedDue claims the hourly read for an account: false while another
// session on this host read it within the interval. The claim is written
// before the read, so parallel sessions do not all ask.
func bankedDue(path string, now time.Time, interval time.Duration) bool {
	if raw, err := os.ReadFile(path); err == nil {
		var st bankedState
		if json.Unmarshal(raw, &st) == nil && !st.CheckedAt.IsZero() && now.Sub(st.CheckedAt) < interval && !st.CheckedAt.After(now.Add(time.Minute)) {
			return false
		}
	}
	writeBankedState(path, now)
	return true
}

func writeBankedState(path string, at time.Time) {
	raw, _ := json.Marshal(bankedState{CheckedAt: at})
	_ = os.MkdirAll(filepath.Dir(path), 0o700)
	_ = os.WriteFile(path, raw, 0o600)
}

// bankedRelease shortens a failed attempt's claim to the retry delay, so the
// next session or the next loop turn on this host may try again.
func bankedRelease(path string, now time.Time, interval, retry time.Duration) {
	writeBankedState(path, now.Add(retry-interval))
}

type bankedDeps struct {
	account func() int64
	// repairing: the scope's account is being moved; the local login may still be the old account's.
	repairing func() bool
	token     func() string
	version   func(context.Context) string
	fetch     func(ctx context.Context, token, userAgent string) (map[string]any, error)
	report    func(ctx context.Context, body map[string]any) error
	statePath func(int64) (string, error)
	now       func() time.Time
	interval  time.Duration
	retry     time.Duration
}

var errBankedNoToken = errors.New("no unexpired Claude access token")
var errBankedRepair = errors.New("account switch of the scope not finished")

// readBankedOnce runs one throttled read and report. It returns false when
// the read was not due.
func readBankedOnce(ctx context.Context, d bankedDeps) (bool, error) {
	if d.repairing != nil && d.repairing() {
		// The token on disk may be the previous account's: it would be filed under the new binding.
		return false, errBankedRepair
	}
	account := d.account()
	path, err := d.statePath(account)
	if err != nil {
		return false, err
	}
	token := d.token()
	if token == "" {
		return false, errBankedNoToken
	}
	if !bankedDue(path, d.now(), d.interval) {
		return false, nil
	}
	rctx, cancel := context.WithTimeout(ctx, bankedTimeout)
	defer cancel()
	ua := ClaudeCLIUserAgent(d.version(rctx))
	observed := d.now().UTC()
	block, err := d.fetch(rctx, token, ua)
	if err == nil && block != nil {
		clean := SanitizeCedarEmber(block)
		if clean["grants_complete"] == false {
			// The provider did not name the complete membership. Even an older server
			// must not mistake the sanitized remainder for an authoritative empty set.
			return true, nil
		}
		body := map[string]any{"source": "session", "observed_at": observed.Format(time.RFC3339Nano), "cedar_ember": clean}
		if account > 0 {
			body["account_id"] = account
		}
		err = d.report(rctx, body)
	}
	if err != nil && d.retry > 0 {
		bankedRelease(path, d.now(), d.interval, d.retry)
	}
	return true, err
}

// StartBankedResetReader runs the reader beside a Claude session and returns
// an idempotent stop function. Failures are logged at debug level only: the
// next hour tries again, and nothing here may disturb the session.
func StartBankedResetReader(ctx context.Context, client *orchestrator.Client, logger *slog.Logger) func() {
	if client == nil {
		return func() {}
	}
	httpClient := &http.Client{Timeout: bankedTimeout}
	var versionOnce sync.Once
	var version string
	deps := bankedDeps{
		account: func() int64 {
			if client.Pool != nil {
				if id, _ := client.Pool.Binding(); id > 0 {
					return id
				}
			}
			id, _ := strconv.ParseInt(os.Getenv("CXX_PROVIDER_ACCOUNT_ID"), 10, 64)
			return id
		},
		repairing: func() bool { return client.Pool != nil && client.Pool.RepairPending() },
		token:     func() string { return claude.UsageAccessToken(bankedTokenMargin) },
		// `claude --version` under the shared auth-child lock, which the running session
		// holds as well, so it never waits on it; bounded by the read's 10 s timeout.
		version: func(ctx context.Context) string {
			versionOnce.Do(func() { version = claude.Version(ctx) })
			return version
		},
		fetch: func(ctx context.Context, token, ua string) (map[string]any, error) {
			return FetchCedarEmber(ctx, httpClient, BankedUsageURL, token, ua)
		},
		report: func(ctx context.Context, body map[string]any) error {
			var out map[string]any
			return client.JSON(ctx, http.MethodPost, "/claude/banked-resets/report", body, &out, 0)
		},
		statePath: bankedStatePath,
		now:       func() time.Time { return time.Now().UTC() },
		interval:  bankedReadInterval,
		retry:     bankedRetry,
	}
	return startBankedLoop(ctx, deps, bankedFirstRead, logger)
}

func startBankedLoop(ctx context.Context, deps bankedDeps, first time.Duration, logger *slog.Logger) func() {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		timer := time.NewTimer(first)
		defer timer.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
			read, err := readBankedOnce(ctx, deps)
			if logger != nil && err != nil {
				logger.Debug("banked resets read", "read", read, "err", err)
			}
			if err != nil && deps.retry > 0 {
				timer.Reset(deps.retry)
			} else {
				timer.Reset(deps.interval)
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			<-done
		})
	}
}
