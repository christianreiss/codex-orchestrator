// terminal-preview exercises the production renderers with deterministic sample
// data. It never reads fleet configuration, credentials, or the network, and is
// a developer command rather than part of the installed cxx command surface.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/accountpool"
	grokapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/grok"
	kimiapp "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/app/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launchpad"
	clx "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/claude/ui"
	cdx "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/persona/codex/ui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/updateprogress"
)

func main() {
	engine := flag.String("engine", "codex", "codex, claude, grok, or kimi")
	scene := flag.String("scene", "startup", "startup, attention, blocked, concurrent, stale, forecast, security, doctor, doctor-fail, accounts, accounts-empty, status-red, help, session, updates, notices, progress, host-update, host-update-ok, host-update-fail, host-update-handoff, prompt, or launchpad")
	minimal := flag.Bool("minimal", false, "portable ASCII output")
	engines := flag.String("engines", "codex,claude,grok,kimi", "launchpad scene: comma-separated engines on the compass")
	defaultsState := flag.String("defaults-state", "ok", "launchpad defaults fixture: ok, offline, reject-once, lost-reply, or slow")
	last := flag.String("last", "", "launchpad scene: engine of the previous launch, the one enter starts")
	mythos := flag.Bool("mythos", false, "launchpad scene: Claude's sample catalog lists Mythos, as with a CVP-verified account")
	flag.Parse()
	if (*engine != "codex" && *engine != "claude" && *engine != "grok" && *engine != "kimi") || flag.NArg() != 0 {
		fmt.Fprintln(os.Stderr, "terminal-preview: use -engine codex, -engine claude, or -engine grok")
		os.Exit(2)
	}
	valid := map[string]bool{"startup": true, "attention": true, "blocked": true, "concurrent": true, "stale": true, "forecast": true, "security": true, "doctor": true, "doctor-fail": true, "accounts": true, "accounts-empty": true, "status-red": true, "help": true, "session": true, "updates": true, "notices": true, "progress": true, "prompt": true, "host-update": true, "host-update-ok": true, "host-update-fail": true, "host-update-handoff": true, "launchpad": true}
	if !valid[*scene] || (*scene == "security" && *engine != "claude") {
		fmt.Fprintln(os.Stderr, "terminal-preview: unknown scene; security requires Claude")
		os.Exit(2)
	}
	if *scene == "launchpad" {
		previewLaunchpad(*engines, *minimal, *defaultsState, *last, *mythos)
		return
	}
	// --minimal in the wrappers switches every renderer to minimal output, not
	// only the caps one call receives; do the same so the preview matches.
	terminalui.SetForceMinimal(*minimal)
	preview(*engine, *scene, *minimal)
}

// previewLaunchpad runs the real picker over sample menus and prints the
// selection instead of launching anything. The menus are illustrative layout
// samples, not the fleet catalog: real menus come from the signed
// model_catalog, which the server derives from api/src/services/model-registry.
// Do not keep these ids in step with the registry.
func previewLaunchpad(list string, minimal bool, defaultsState, last string, mythos bool) {
	efforts := []string{"low", "medium", "high", "xhigh"}
	samples := map[string]launchpad.Engine{
		// Tiers as the signed catalog carries them: with one engine on the
		// host (-engines claude), its models fill the model cross.
		"codex": {Name: "codex", Model: "gpt-6-astra", Effort: "medium", Models: []launchpad.Model{
			{ID: "gpt-6-astra", Tier: 5, Efforts: append(efforts, "max", "ultra"), DefaultEffort: "medium"},
			{ID: "gpt-6.1-sol", Tier: 3, Efforts: append(efforts, "max", "ultra"), DefaultEffort: "low"},
			{ID: "gpt-6.1-terra", Tier: 2, Efforts: append(efforts, "max", "ultra"), DefaultEffort: "low"},
			{ID: "gpt-6-luna", Tier: 1, Efforts: append(efforts, "max"), DefaultEffort: "medium"},
		}},
		"claude": {Name: "claude", Model: "claude-opus-5-5", Effort: "medium", Models: []launchpad.Model{
			{ID: "claude-fable-5-2", Tier: 5, Efforts: append(efforts, "max"), DefaultEffort: "medium"},
			{ID: "claude-opus-5-5", Tier: 4, Efforts: append(efforts, "max"), DefaultEffort: "medium"},
			{ID: "claude-sonnet-5-5", Tier: 3, Efforts: append(efforts, "max"), DefaultEffort: "medium"},
			{ID: "claude-haiku-5-5", Tier: 1, Efforts: append(efforts, "max"), DefaultEffort: "medium"},
			{ID: "claude-haiku-4-5-20251001", Tier: 1},
		}},
		"kimi": {Name: "kimi", Model: "kimi-code/kimi-for-coding", Effort: "high", Models: []launchpad.Model{{ID: "kimi-code/kimi-for-coding", Efforts: []string{"low", "high", "max"}, DefaultEffort: "high"}}},
		"grok": {Name: "grok", Model: "grok-4.7", Effort: "high", Models: []launchpad.Model{
			{ID: "grok-4.7", Tier: 2, Efforts: efforts, DefaultEffort: "high"},
			{ID: "grok-4.7-build-fast", Tier: 2, Efforts: efforts, DefaultEffort: "high"},
		}},
	}
	if mythos {
		// The server lists Mythos after Fable while an enabled Claude account
		// is CVP-verified; the launchpad then puts it in Fable's place.
		claude := samples["claude"]
		claude.Models = append([]launchpad.Model{claude.Models[0], {ID: "claude-mythos-5-2", Tier: 5, Efforts: append(efforts, "max"), DefaultEffort: "medium"}}, claude.Models[1:]...)
		samples["claude"] = claude
	}
	var chosen []launchpad.Engine
	defaults := &previewDefaults{values: map[string]launchpad.FleetDefault{}, state: defaultsState}
	for _, name := range strings.Split(list, ",") {
		if e, ok := samples[strings.TrimSpace(name)]; ok {
			if e.Name != "grok" {
				used := map[string]int{"codex": 42, "claude": 88}[e.Name]
				e.Weekly = &accountpool.WeeklyUsage{Used: &used, FetchedAt: time.Now().Format(time.RFC3339), ResetAt: time.Now().Add(24 * time.Hour).Format(time.RFC3339)}
			}
			chosen = append(chosen, e)
			defaults.values[e.Name] = launchpad.FleetDefault{Engine: e.Name, Model: e.Model, Effort: e.Effort}
		}
	}
	caps := terminalui.DetectCapsFor(os.Stderr, "auto")
	if minimal {
		caps = terminalui.MinimalCaps(caps)
	}
	var previous *launchpad.Selection
	if last != "" {
		previous = &launchpad.Selection{Engine: last}
	}
	selection, err := launchpad.Run(context.Background(), os.Stdin, os.Stderr, chosen, previous, caps, defaults)
	if err != nil {
		fmt.Fprintln(os.Stderr, "terminal-preview:", err)
		os.Exit(1)
	}
	fmt.Printf("would launch %s native args: %q\n", selection.Engine, launchpad.NativeArgs(selection))
}

// Preview saves stay in memory; no configuration or fleet state is touched.
type previewDefaults struct {
	mu       sync.Mutex
	values   map[string]launchpad.FleetDefault
	state    string
	attempts int
}

func (d *previewDefaults) Get(_ context.Context, engine string) (launchpad.FleetDefault, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.state == "offline" {
		return launchpad.FleetDefault{}, errors.New("preview is offline")
	}
	return d.values[engine], nil
}

func (d *previewDefaults) Set(ctx context.Context, selected launchpad.Selection) (launchpad.FleetDefault, error) {
	delay := 250 * time.Millisecond
	if d.state == "slow" {
		delay = 2 * time.Second
	}
	select {
	case <-ctx.Done():
		return launchpad.FleetDefault{}, ctx.Err()
	case <-time.After(delay):
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	d.attempts++
	if d.state == "offline" {
		return launchpad.FleetDefault{}, errors.New("preview is offline")
	}
	if d.state == "reject-once" && d.attempts == 1 {
		return launchpad.FleetDefault{}, launchpad.ErrDefaultsRejected
	}
	value := launchpad.FleetDefault{Engine: selected.Engine, Model: selected.Model, Effort: selected.Effort}
	d.values[selected.Engine] = value
	if d.state == "lost-reply" {
		return launchpad.FleetDefault{}, errors.New("preview reply lost")
	}
	return value, nil
}

func preview(engine, scene string, minimal bool) {
	caps := cdx.DetectCapsFor(os.Stdout, "auto")
	prefix, model, version := "cdx", "gpt-6-astra", "0.144.1"
	if engine == "claude" {
		caps = clx.DetectCapsFor(os.Stdout, "auto")
		prefix, model, version = "clx", "claude-opus-4-6", "2.1.71"
	}
	if engine == "kimi" {
		prefix, model, version = "ckx", "kimi-code/kimi-for-coding", "2.5.3"
	}
	if engine == "grok" {
		prefix, model, version = "cgx", "grok-4.7", "1.0.46"
		caps.Theme = terminalui.ThemeGreen
	}
	if minimal {
		caps = cdx.MinimalCaps(caps)
	}
	switch scene {
	case "accounts", "accounts-empty":
		previewAccounts(os.Stdout, engine, prefix, scene == "accounts-empty")
		return
	case "doctor-fail":
		cdx.PrintDoctor(os.Stdout, caps, doctorFailReport(engine, prefix, version))
		return
	case "host-update", "host-update-ok", "host-update-fail", "host-update-handoff":
		previewHostUpdate(caps, scene)
		return

	case "help":
		if engine == "kimi" {
			kimiapp.PrintWrapperHelp(os.Stdout, caps)
			return
		}
		if engine == "grok" {
			grokapp.PrintWrapperHelp(os.Stdout, caps)
			return
		}
		if engine == "claude" {
			clx.PrintWrapperHelp(os.Stdout, caps)
		} else {
			cdx.PrintWrapperHelp(os.Stdout, caps)
		}
		return
	case "doctor":
		cdx.PrintDoctor(os.Stdout, caps, cdx.DoctorReport{
			Engine: prefix, When: time.Date(2026, 9, 7, 12, 0, 0, 0, time.UTC),
			Rows: []cdx.DoctorRow{
				{Label: "Config", Tone: cdx.ToneOK, Value: "signature verified; engine " + engine},
				{Label: "Client", Tone: cdx.ToneOK, Value: engine + " " + version},
				{Label: "Auth", Tone: cdx.ToneOK, Value: "credentials present and usable"},
				{Label: "API", Tone: cdx.ToneOK, Value: "reachable in 42ms"},
				{Label: "Settings", Tone: cdx.ToneWarn, Value: "local settings changed since the last fleet sync",
					Hint: "Run `" + prefix + " sync` to apply the managed settings, then retry `" + prefix + " doctor`."},
				{Label: "Cron", Tone: cdx.ToneOK, Value: "shared cxx schedule installed"},
			},
			Result: cdx.DoctorRow{Label: "result", Tone: cdx.ToneWarn, Value: "One check needs attention; sign-in is usable."},
		})
		return
	case "session":
		cdx.PrintExitFooter(os.Stdout, caps, prefix, cdx.ExitFooter{RunDuration: 12*time.Minute + 34*time.Second, ExitCode: 0, AuthStatus: "synced", AuthTone: cdx.ToneOK, EngineName: engine, EngineVersion: version})
		cdx.PrintExitFooter(os.Stdout, caps, prefix, cdx.ExitFooter{RunDuration: 2*time.Minute + 7*time.Second, ExitCode: 0, AuthStatus: "upload failed; local credentials retained", AuthTone: cdx.ToneFail, EngineName: engine, EngineVersion: version})
		return
	case "notices":
		for _, n := range []cdx.Notice{
			{Prefix: prefix, Topic: cdx.TopicSync, Tone: cdx.ToneDim, Message: strings.ToUpper(engine[:1]) + engine[1:] + " updated 0.144.0 → " + version},
			{Prefix: prefix, Topic: cdx.TopicAuth, Tone: cdx.ToneDim, Message: "credentials removed: this host needs approval"},
			{Prefix: prefix, Topic: cdx.TopicSession, Tone: cdx.ToneDim, Message: "another session is active; managed sync paused"},
			{Prefix: prefix, Topic: cdx.TopicUpload, Tone: cdx.ToneFail, Message: "server rejected the credential upload", Details: []string{"Retry with `" + prefix + " auth-upload` later."}},
		} {
			cdx.PrintNotice(os.Stdout, caps, n)
		}
		return
	case "progress":
		title := strings.ToUpper(engine[:1]) + engine[1:]
		p := cdx.StartProgress(os.Stdout, caps, prefix, cdx.TopicSync, "syncing with orchestrator")
		time.Sleep(700 * time.Millisecond)
		p.Done("synced with orchestrator")
		p = cdx.StartProgress(os.Stdout, caps, prefix, cdx.TopicUpload, "uploading credentials")
		time.Sleep(700 * time.Millisecond)
		p.Done("credentials uploaded and accepted")
		p = cdx.StartProgress(os.Stdout, caps, prefix, cdx.TopicUpdate, "installing "+title+" CLI "+version)
		time.Sleep(700 * time.Millisecond)
		p.Fail(title + " CLI install failed: download unavailable")
		return
	case "prompt":
		if engine == "grok" {
			terminalui.PrintNotice(os.Stdout, caps, terminalui.Notice{Prefix: prefix, Topic: terminalui.TopicQuota, Tone: terminalui.ToneDim, Message: "Grok quota telemetry and quota-based recommendations are unavailable."})
			return
		}
		other, otherName := "Claude (clx)", "claude"
		if engine == "claude" {
			other, otherName = "Codex (cdx)", "codex"
		}
		self := "Codex (cdx)"
		if engine == "claude" {
			self = "Claude (clx)"
		}
		ctx := context.Background()
		width := cdx.PromptBodyWidth(caps, prefix, cdx.TopicQuota)
		q := cdx.Question{Prefix: prefix, Topic: cdx.TopicQuota, Tone: cdx.ToneWarn, Title: "Recommend " + other, Details: []string{
			self + ": 5h 97% used; resets in 1h12m",
			other + ": 5h 18% used; resets in 3h5m",
		}, Body: cdx.QuotaCompareLines(caps, []cdx.QuotaCompare{
			{Label: self, Used: 97, Window: 5 * time.Hour, ResetIn: 72 * time.Minute, Age: 12 * time.Minute},
			{Label: other, Used: 18, Window: 5 * time.Hour, ResetIn: 185 * time.Minute, Age: 90 * time.Second},
		}, width)}
		verb := func(name string) string {
			if name == self {
				return "Keep " + name
			}
			return "Switch to " + name
		}
		answer, err := cdx.Select(ctx, caps, os.Stdin, os.Stdout, q, []cdx.Option{
			{Key: "1", Label: verb("Codex (cdx)")}, {Key: "2", Label: verb("Claude (clx)")},
			{Key: "3", Label: verb("Codex (cdx)") + ", remember today"}, {Key: "4", Label: verb("Claude (clx)") + ", remember today"},
		}, map[bool]string{true: "1", false: "2"}[engine == "claude"])
		if err != nil {
			fmt.Fprintln(os.Stdout)
			cdx.PrintNotice(os.Stdout, caps, cdx.Notice{Prefix: prefix, Topic: cdx.TopicQuota, Tone: cdx.ToneDim, Message: "cancelled; nothing started"})
			return
		}
		if (answer == "2" || answer == "4") != (engine == "claude") {
			cdx.PrintNotice(os.Stdout, caps, cdx.Notice{Prefix: prefix, Topic: cdx.TopicQuota, Tone: cdx.ToneOK, Message: "starting " + otherName})
		}
		return
	case "updates":
		fmt.Fprintln(os.Stdout, cdx.UpdateProgress(caps, prefix, "wrapper", "0.7.28", "0.8.0"))
		fmt.Fprintln(os.Stdout, cdx.UpdateComplete(caps, prefix, "wrapper", "0.8.0", true))
		fmt.Fprintln(os.Stdout, cdx.UpdateFailure(caps, prefix, engine, version, fmt.Errorf("download unavailable; installed version retained")))
		return
	}

	in := cdx.ScreenInput{
		WrapperVersion: "0.8.0", WrapperTone: cdx.ToneOK,
		CodexVersion: version, CodexTone: cdx.ToneOK,
		HostFQDN: "ws01.example.net", Model: model, Effort: "high", APICalls: 1284,
		Dots: []cdx.HealthDot{
			{Name: "api", Tone: cdx.ToneOK}, {Name: "auth", Tone: cdx.ToneOK},
			{Name: "agents", Tone: cdx.ToneOK, Updated: true},
			{Name: "config", Tone: cdx.ToneOK}, {Name: "skills", Tone: cdx.ToneOK},
		},
		QuotaRows: []cdx.QuotaRow{
			{Label: "5h", Used: 32, ResetAfter: 2*time.Hour + 18*time.Minute, WindowDuration: 5 * time.Hour},
			{Label: "weekly", Used: 64, ResetAfter: 84 * time.Hour, WindowDuration: 168 * time.Hour},
		},
		SessionRows: []cdx.SessionRow{{Label: "local procs", Count: 1}, {Label: "hosts 30m", Count: 8}, {Label: "syncs UTC day", Count: 143}},
		ResultLabel: "Managed state is current. Ready to launch " + strings.ToUpper(engine[:1]) + engine[1:] + ".", ResultTone: cdx.ToneOK,
	}
	switch scene {
	case "attention":
		// Needs you without blocking: the host waits for an access answer.
		// Everything else here repairs itself and stays plain information:
		// a config sync that retries, a hot 5-hour pace, a wrapper update.
		in.Insecure = true
		in.Dots[1].Tone = cdx.ToneWarn
		in.Dots[3].Tone, in.Dots[3].Note = cdx.ToneDim, terminalui.RetriesNote
		in.QuotaRows[0].Used = 86
		if engine != "grok" { // Grok reports no quota windows
			// The 5-hour row shows these facts; only compact output repeats them.
			in.QuotaHot = "5-hour quota high (86% used; resets in 2h 18m)"
		}
		in.WrapperTone, in.WrapperTarget = cdx.ToneDim, "0.8.1"
		in.NeedsYou = []terminalui.NeedItem{terminalui.AccessRequestNeed(in.HostFQDN)}
	case "blocked":
		// One fault, one remedy: the failed sign-in names its command once.
		in.Dots[1].Tone = cdx.ToneFail
		in.NeedsYou = []terminalui.NeedItem{terminalui.SignInNeed(prefix)}
	case "concurrent":
		in.Concurrent = true
		in.ConcurrentNote = "Managed content sync paused; auth freshness remains active."
		in.ResultLabel = in.ConcurrentNote
		for i := 2; i < len(in.Dots); i++ {
			in.Dots[i].Tone, in.Dots[i].Updated = cdx.ToneDim, false
		}
	case "stale":
		for i := range in.QuotaRows {
			in.QuotaRows[i].Stale = true
			in.QuotaRows[i].Note = "last reported usage"
		}
		in.QuotaRows[0].Used = 100
		in.QuotaWarn = "Quota telemetry is stale; awaiting a new report."
		in.ResultLabel, in.ResultTone = "Last-known usage is shown for context. Sign-in remains usable.", cdx.ToneWarn
	case "status-red":
		applyStatusRed(&in, prefix)
	case "forecast":
		in.QuotaRows[0].Used = 94
		in.QuotaRows[0].ResetAfter = 42 * time.Minute
		in.QuotaRows[0].Projection = "~123% at reset; 100% in 18m"
		in.QuotaRows[0].Projected = 123
		in.QuotaRows[0].ProjectionTone = cdx.ToneWarn
		in.ResultLabel, in.ResultTone = "Quota forecast crosses the limit before reset; advisory only.", cdx.ToneWarn
	}
	in.Logo = scene != "status-red" // every other scene is a launch
	if engine == "grok" || engine == "kimi" {
		// Grok and Kimi render through terminalui directly, as their real
		// wrappers do; without this Kimi fell through to the Codex card.
		input := terminalui.ScreenInput{Prefix: prefix, EngineName: engine, WrapperVersion: in.WrapperVersion, WrapperTone: in.WrapperTone, WrapperTarget: in.WrapperTarget, EngineVersion: version, HostFQDN: in.HostFQDN, Insecure: in.Insecure, Model: model, Effort: in.Effort, Dots: in.Dots, SessionRows: in.SessionRows, Concurrent: in.Concurrent, ConcurrentNote: in.ConcurrentNote, ResultLabel: in.ResultLabel, ResultTone: in.ResultTone, QuotaAccounts: in.QuotaAccounts, QuotaWarn: in.QuotaWarn, QuotaHot: in.QuotaHot, QuotaBlock: in.QuotaBlock, NeedsYou: in.NeedsYou, Logo: in.Logo}
		if engine == "kimi" {
			input.QuotaRows = in.QuotaRows
		}
		if engine == "grok" && (scene == "stale" || scene == "forecast") {
			input.ResultLabel = "Grok quota telemetry is unavailable; subscription sign-in remains usable."
			input.ResultTone = terminalui.ToneWarn
		}
		if minimal {
			terminalui.PrintMinimalScreen(os.Stdout, input)
		} else {
			terminalui.PrintBootScreen(os.Stdout, input)
		}
		return
	}
	if engine == "claude" {
		input := clx.ScreenInput{
			WrapperVersion: in.WrapperVersion, WrapperTone: in.WrapperTone,
			ClaudeVersion: version, ClaudeTone: in.CodexTone,
			HostFQDN: in.HostFQDN, Insecure: in.Insecure, Model: model, Effort: in.Effort, APICalls: in.APICalls,
			NeedsYou: in.NeedsYou, Dots: in.Dots, QuotaRows: in.QuotaRows, QuotaWarn: in.QuotaWarn, QuotaHot: in.QuotaHot, QuotaBlock: in.QuotaBlock, QuotaAccounts: in.QuotaAccounts,
			SessionRows: in.SessionRows, Concurrent: in.Concurrent, ConcurrentNote: in.ConcurrentNote,
			ResultLabel: in.ResultLabel, ResultTone: in.ResultTone, BypassPermissions: scene == "security", Logo: in.Logo,
		}
		if minimal {
			clx.PrintMinimalScreen(os.Stdout, input)
		} else {
			clx.PrintBootScreen(os.Stdout, input)
		}
		return
	}
	if minimal {
		cdx.PrintMinimalScreen(os.Stdout, in)
	} else {
		cdx.PrintBootScreen(os.Stdout, in)
	}
}

// previewHostUpdate plays `cxx update` against sample data: the same card, the
// same rows and the same options the command uses, without a network or a
// fleet configuration behind them.
//
//	host-update          a sync held by an active session: Needs attention
//	host-update-ok       every component current or updated: Updated
//	host-update-fail     an install that failed: Failed
//	host-update-handoff  the wrapper restarts into a new release mid-run
func previewHostUpdate(caps terminalui.Caps, scene string) {
	engines := []terminalui.UpdateEngine{{Name: "codex", Label: "Codex"}, {Name: "claude", Label: "Claude"}, {Name: "grok", Label: "Grok"}, {Name: "kimi", Label: "Kimi Code"}}
	start := func() *terminalui.UpdateCard {
		card := terminalui.StartUpdateCard(os.Stdout, caps, terminalui.UpdateCardOptions{LabelWidth: 9})
		card.SetHost("web01.example.org")
		return card
	}
	pause := func(ms int) { time.Sleep(time.Duration(ms) * time.Millisecond) }

	var card *terminalui.UpdateCard
	if scene == "host-update-handoff" {
		card = start()
		wrapper := card.Wrapper("1.1.4")
		card.Announce(engines)
		wrapper.SetVersion("1.1.4 → 1.1.6")
		for _, percent := range []int64{0, 30, 60, 90, 100} {
			wrapper.Observe(updateprogress.Event{Phase: "downloading", Artifact: "cxx", Bytes: percent << 17, Total: 100 << 17})
			pause(140)
		}
		wrapper.Observe(updateprogress.Event{Phase: "installing"})
		pause(260)
		wrapper.Finish(terminalui.ToneOK, "1.1.4 → 1.1.6", "updated · restarting", terminalui.Updated())
		card.Handoff()
		// The new release continues with its own card, which names the update
		// the old one finished: it knows the version it came from.
		card = start()
		if card.Framed() { // the compact rows keep to the engines: the old release printed its receipt there
			card.Wrapper("1.1.6").Finish(terminalui.ToneOK, "1.1.4 → 1.1.6", "updated · restarted", terminalui.Updated())
		}
		card.Announce(engines)
	} else {
		card = start()
		wrapper := card.Wrapper("1.1.6")
		card.Announce(engines)
		pause(260)
		wrapper.Finish(terminalui.ToneOK, "1.1.6", "up to date")
	}
	rows := card.Engines(engines)
	codex, claude, grok, kimi := rows[0], rows[1], rows[2], rows[3]
	codex.SetVersion("0.161.0 → 0.162.0")
	claude.SetVersion("2.1.294 → 2.1.295")
	grok.SetVersion("1.0.46 → 1.0.50")
	kimi.SetVersion("2.5.3")
	claude.Observe(updateprogress.Event{Phase: "installing"})
	for _, percent := range []int64{0, 25, 50, 75, 100} {
		codex.Observe(updateprogress.Event{Phase: "downloading", Artifact: "CLI", Bytes: percent << 20, Total: 100 << 20})
		grok.Observe(updateprogress.Event{Phase: "downloading", Artifact: "package", Bytes: percent << 19, Total: 50 << 20})
		pause(140)
	}
	codex.Observe(updateprogress.Event{Phase: "downloading", Artifact: "companion", Bytes: 5 << 20, Total: 10 << 20})
	grok.Observe(updateprogress.Event{Phase: "verifying"})
	pause(180)
	for _, row := range rows {
		row.Observe(updateprogress.Event{Phase: "waiting for sync"})
	}
	pause(180)
	switch scene {
	case "host-update-fail":
		codex.Observe(updateprogress.Event{Phase: "syncing"})
		pause(180)
		codex.Finish(terminalui.ToneOK, "0.161.0 → 0.162.0", "updated · synced", terminalui.Updated())
		claude.Finish(terminalui.ToneFail, "2.1.294", "update failed: installed version \"2.1.294\" does not match target 2.1.295 · sync skipped")
		grok.Finish(terminalui.ToneOK, "1.0.46 → 1.0.50", "updated · synced", terminalui.Updated())
		kimi.Finish(terminalui.ToneWarn, "2.5.3", "skipped: binary override · synced", terminalui.Informational())
	case "host-update-ok", "host-update-handoff":
		codex.Observe(updateprogress.Event{Phase: "syncing"})
		pause(180)
		codex.Finish(terminalui.ToneOK, "0.161.0 → 0.162.0", "updated · synced", terminalui.Updated())
		claude.Observe(updateprogress.Event{Phase: "syncing"})
		pause(180)
		claude.Finish(terminalui.ToneOK, "2.1.294 → 2.1.295", "updated · libc: glibc · synced", terminalui.Updated())
		grok.Finish(terminalui.ToneOK, "1.0.46 → 1.0.50", "updated · synced", terminalui.Updated())
		kimi.Finish(terminalui.ToneOK, "2.5.3", "up to date · synced")
	default:
		codex.Observe(updateprogress.Event{Phase: "syncing"})
		pause(180)
		codex.Finish(terminalui.ToneWarn, "0.161.0 → 0.162.0", "updated · sync paused: active session",
			terminalui.Hint("Close the active Codex session, then run cxx update again."))
		claude.Observe(updateprogress.Event{Phase: "syncing"})
		pause(180)
		claude.Finish(terminalui.ToneOK, "2.1.294 → 2.1.295", "updated · synced", terminalui.Updated())
		grok.Finish(terminalui.ToneOK, "1.0.46 → 1.0.50", "updated · synced", terminalui.Updated())
		kimi.Finish(terminalui.ToneOK, "2.5.3", "up to date · synced")
	}
	card.Close()
}
