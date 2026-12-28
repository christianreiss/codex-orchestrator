// Package ui adapts the claude persona to the shared terminal visual system.
package ui

import (
	"io"
	"os"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

type ScreenInput struct {
	LoginWarning   string
	WrapperVersion string
	WrapperTone    Tone
	WrapperTarget  string

	ClaudeVersion string
	ClaudeTone    Tone
	ClaudeTarget  string

	HostFQDN string
	Insecure bool
	Model    string
	Effort   string
	APICalls int64

	Concurrent        bool
	ConcurrentNote    string
	BypassPermissions bool
	Dots              []HealthDot
	QuotaRows         []QuotaRow
	QuotaAccounts     []terminalui.QuotaAccount
	QuotaNote         string
	QuotaPace         terminalui.PaceNote
	QuotaWarn         string
	QuotaHot          string // compact and headless only; the quota row shows it on the card
	QuotaBlock        string
	SessionRows       []SessionRow

	// NeedsYou lists what waits for the operator on this host: an access
	// request, a sign-in (terminalui.NeedItem).
	NeedsYou    []terminalui.NeedItem
	ResultLabel string
	ResultTone  Tone
	ActionPath  string // printed whole after the card; see terminalui.ScreenInput
	Theme       string
	Logo        bool // the Iris mark above the card; see terminalui.ScreenInput

	Launch LaunchInfo
}

func sharedScreen(in ScreenInput) terminalui.ScreenInput {
	return terminalui.ScreenInput{
		Prefix: "clx", EngineName: "claude",
		SkipBanner:        os.Getenv("CLX_SKIP_BANNER") == "1",
		WrapperVersion:    in.WrapperVersion,
		WrapperTone:       in.WrapperTone,
		WrapperTarget:     in.WrapperTarget,
		EngineVersion:     in.ClaudeVersion,
		EngineTone:        in.ClaudeTone,
		EngineTarget:      in.ClaudeTarget,
		HostFQDN:          in.HostFQDN,
		Insecure:          in.Insecure,
		Model:             in.Model,
		Effort:            in.Effort,
		APICalls:          in.APICalls,
		Concurrent:        in.Concurrent,
		ConcurrentNote:    in.ConcurrentNote,
		BypassPermissions: in.BypassPermissions,
		Dots:              in.Dots,
		QuotaRows:         in.QuotaRows,
		QuotaAccounts:     in.QuotaAccounts,
		QuotaNote:         in.QuotaNote,
		QuotaPace:         in.QuotaPace,
		QuotaWarn:         in.QuotaWarn,
		QuotaHot:          in.QuotaHot,
		QuotaBlock:        in.QuotaBlock,
		SessionRows:       in.SessionRows,
		NeedsYou:          in.NeedsYou,
		ResultLabel:       in.ResultLabel,
		ResultTone:        in.ResultTone,
		ActionPath:        in.ActionPath,
		Theme:             in.Theme,
		Logo:              in.Logo,
		Launch:            in.Launch,
	}
}

// Verdict is the card's verdict (terminalui.Verdict): what an exit status
// follows.
func Verdict(in ScreenInput) Tone {
	tone, _ := terminalui.Verdict(sharedScreen(in))
	return tone
}

func PrintBootScreen(w io.Writer, in ScreenInput) {
	terminalui.PrintBootScreen(w, sharedScreen(in))
	printLoginWarning(w, in)
}
func PrintMinimalScreen(w io.Writer, in ScreenInput) {
	terminalui.PrintMinimalScreen(w, sharedScreen(in))
	printLoginWarning(w, in)
}

func printLoginWarning(w io.Writer, in ScreenInput) {
	if in.LoginWarning != "" {
		terminalui.Say(w, "clx", terminalui.ToneWarn, terminalui.TopicAuth, in.LoginWarning)
	}
}
