package kimi

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/installspace"
	native "github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/kimi"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/launcherdoctor"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/memoryrouting"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
	"github.com/pelletier/go-toml"
)

// doctorInput is what status() already measured; the doctor adds local checks
// and never reads or changes credentials.
type doctorInput struct {
	Config        *config.Config
	Home          string
	CLIPath       string
	EngineVersion string
	VersionErr    error
	Auth          *startupAuth
	AuthErr       error
	Latency       time.Duration
}

func doctorReport(in doctorInput) terminalui.DoctorReport {
	report := terminalui.DoctorReport{Engine: "ckx", When: time.Now()}
	hints := []string{}
	exe, _ := os.Executable()
	launcherRow := launcherdoctor.Row(context.Background(), exe, []string{config.EngineKimi}, false)
	if launcherRow.Tone != terminalui.ToneOK {
		launcherRow.Hint = launcherdoctor.LauncherHint
	}
	report.Rows = append(report.Rows, launcherRow)
	launcherdoctor.AppendPersonaLinksRow(&report.Rows, in.Config)
	launcherdoctor.AppendMessagingRow(&report.Rows, in.Config)
	report.Rows = append(report.Rows, launcherdoctor.PlanRow(config.EngineKimi))
	suspended := in.Config.EngineSuspended(config.EngineKimi)
	if refusal := launchRefusal(in.Config, in.AuthErr); refusal != nil && refusal.Error() == config.FleetDisabledMessage(config.EngineKimi) {
		suspended = true
	}
	// hint is the row's own Guidance step; a warning without one is read as
	// information (terminalui.DoctorTone, TD-10).
	row := func(label string, tone terminalui.Tone, value string, hint ...string) {
		report.Rows = append(report.Rows, terminalui.DoctorRow{Label: label, Tone: tone, Value: value, Hint: strings.Join(hint, " ")})
	}

	if source := in.Config.SourcePath(); source != "" {
		row("Paths", terminalui.ToneOK, fmt.Sprintf("home=%s config=%s", in.Home, source))
	} else {
		row("Paths", terminalui.ToneOK, "home="+in.Home)
	}

	switch {
	case in.VersionErr != nil || in.EngineVersion == "":
		row("CLI", terminalui.ToneFail, "Kimi CLI missing or unusable")
		if !suspended {
			hints = append(hints, "Run `ckx update` to install the fleet's Kimi CLI.")
		}
	default:
		tone, value := terminalui.ToneOK, fmt.Sprintf("kimi %s (%s)", in.EngineVersion, in.CLIPath)
		if in.Auth != nil && in.Auth.Versions != nil {
			target := stringValue(in.Auth.Versions.ClientVersionOverride)
			if target == "" {
				target = stringValue(in.Auth.Versions.ClientVersion)
			}
			if target != "" && target != "latest" && target != in.EngineVersion {
				// A CLI update is information (TD-10): maintenance converges it.
				tone, value = terminalui.ToneDim, value+"; fleet target "+target
			}
		}
		row("CLI", tone, value)
	}

	configPath := filepath.Join(in.Home, "config.toml")
	if raw, err := os.ReadFile(configPath); errors.Is(err, os.ErrNotExist) {
		row("Config", terminalui.ToneWarn, "config.toml missing", "Run `ckx sync` to restore the fleet config.")
	} else if err != nil {
		row("Config", terminalui.ToneFail, err.Error())
	} else if _, err := toml.LoadBytes(raw); err != nil {
		row("Config", terminalui.ToneFail, "config.toml does not parse: "+err.Error())
	} else {
		row("Config", terminalui.ToneOK, fmt.Sprintf("config.toml parses; %d fleet-owned keys", ownedKeyCount()))
	}

	row(instructionsCheck(in.Home))
	row(skillsCheck())
	if label, tone, value := managedPolicyCheck(managedPolicyRoot()); tone != terminalui.ToneOK || !strings.HasPrefix(value, "none") {
		hint := ""
		if tone == terminalui.ToneWarn {
			hint = "Kimi's organization policy outranks the fleet config; ask the host administrator to allow the fleet hooks and MCP servers (ckx never writes there)."
		}
		row(label, tone, value, hint)
	}

	authTone, authValue := terminalui.ToneOK, "subscription account available"
	refusal := launchRefusal(in.Config, in.AuthErr)
	switch {
	case refusal != nil:
		// An administrator decision, not a login problem: `ckx login` cannot fix it.
		authTone, authValue = terminalui.ToneFail, refusal.Error()
		if refusal.Error() == config.FleetDisabledMessage(config.EngineKimi) {
			row("Engine", terminalui.ToneFail, "suspended (fleet)")
			hints = append(hints, refusal.Error()+" Launches and maintenance are paused until it is switched back on; nothing on this host needs repair.")
		}
	case in.AuthErr != nil:
		authTone = terminalui.ToneFail
		if summary, advice := operatorerror.Describe(in.AuthErr, "ckx"); summary != "" {
			authValue = summary
			hints = append(hints, advice...)
		} else {
			authValue = in.AuthErr.Error()
		}
	case in.Auth == nil || in.Auth.VerificationState != "verified":
		if in.Auth != nil && in.Auth.PoolVerifiedAccounts > 0 {
			authValue = fmt.Sprintf("%d leasable pool account(s); no account-less login", in.Auth.PoolVerifiedAccounts)
			break
		}
		authTone, authValue = terminalui.ToneFail, "no verified Kimi login"
	}
	row("Auth", authTone, authValue)

	latencyTone := terminalui.ToneOK
	switch {
	case in.Latency > 5*time.Second:
		latencyTone = terminalui.ToneFail
	case in.Latency > 2*time.Second:
		latencyTone = terminalui.ToneWarn
	}
	row("Latency", latencyTone, in.Latency.Truncate(time.Millisecond).String())

	row(diskCheck(in.Home))

	report.Rows = append(report.Rows, launcherdoctor.CronRow("ckx"))
	session := "local"
	if os.Getenv("SSH_TTY") != "" || os.Getenv("SSH_CONNECTION") != "" {
		session = "ssh"
	}
	row("SSH env", terminalui.ToneOK, "session="+session+"; TERM="+os.Getenv("TERM"))

	report.Result = launcherdoctor.Verdict(report.Rows)
	report.Hints = hints
	return report
}

func ownedKeyCount() int {
	state, err := native.StateDir()
	if err != nil {
		return 0
	}
	raw, err := os.ReadFile(filepath.Join(state, "managed-keys.json"))
	if err != nil {
		return 0
	}
	var owned struct {
		Paths map[string]string `json:"paths"`
	}
	if json.Unmarshal(raw, &owned) != nil {
		return 0
	}
	return len(owned.Paths)
}

func instructionsCheck(home string) (string, terminalui.Tone, string, string) {
	body, err := os.ReadFile(filepath.Join(home, "AGENTS.md"))
	if err != nil {
		return "Instructions", terminalui.ToneWarn, "AGENTS.md missing", "Run `ckx sync` to restore the fleet AGENTS.md."
	}
	state, err := native.StateDir()
	if err != nil {
		return "Instructions", terminalui.ToneWarn, err.Error(), ""
	}
	recorded, err := os.ReadFile(filepath.Join(state, "managed-agents.sha256"))
	if err != nil {
		return "Instructions", terminalui.ToneWarn, "AGENTS.md present but not fleet-managed", ""
	}
	sum := sha256.Sum256(withoutMemoryReminder(body))
	if strings.TrimSpace(string(recorded)) != hex.EncodeToString(sum[:]) {
		return "Instructions", terminalui.ToneWarn, "AGENTS.md changed locally; the next sync restores it", ""
	}
	return "Instructions", terminalui.ToneOK, "AGENTS.md matches the fleet document", ""
}

func skillsCheck() (string, terminalui.Tone, string, string) {
	store, err := native.Skills()
	if err != nil {
		return "Skills", terminalui.ToneWarn, err.Error(), ""
	}
	owned, intact := store.Count(), len(store.Digests())
	switch {
	case owned == 0:
		return "Skills", terminalui.ToneWarn, "no fleet skills installed in " + store.Root, "Run `ckx sync` to install the fleet skills."
	case intact < owned:
		return "Skills", terminalui.ToneWarn, fmt.Sprintf("%d of %d fleet skills drifted; the next sync restores them", owned-intact, owned), ""
	}
	return "Skills", terminalui.ToneOK, fmt.Sprintf("%d fleet skills in %s", owned, store.Root), ""
}

func diskCheck(home string) (string, terminalui.Tone, string, string) {
	capacity, err := installspace.Inspect(home)
	if err != nil {
		return "Disk", terminalui.ToneWarn, err.Error(), ""
	}
	freeMB := capacity.Bytes / installspace.MiB
	tone := terminalui.ToneOK
	switch {
	case freeMB < 500:
		tone = terminalui.ToneFail
	case freeMB < 1000:
		tone = terminalui.ToneWarn
	}
	hint := ""
	if tone != terminalui.ToneOK {
		hint = launcherdoctor.DiskHint
	}
	return "Disk", tone, fmt.Sprintf("%dMB free", freeMB), hint
}

// The reminder is a separately owned prefix; compare the fleet instructions
// themselves so a legitimate memory routing sync never looks like user drift.
func withoutMemoryReminder(body []byte) []byte {
	text := string(body)
	for strings.HasPrefix(text, memoryrouting.Start+"\n") {
		end := strings.Index(text, memoryrouting.End+"\n\n")
		if end < 0 {
			return body
		}
		text = text[end+len(memoryrouting.End)+2:]
	}
	return []byte(text)
}
