package launcherdoctor

import (
	"crypto/ed25519"
	"errors"
	"fmt"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/config"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/layout"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/signing"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/terminalui"
)

// PersonaLinksRow reports persona links (cdx/clx/cgx/ckx) that disagree with
// the host's engine assignment: an assigned engine without its link, or a link
// left behind for an engine that was taken off the host. Maintenance repairs
// writable directories by itself, so the row matters most for a root-owned
// directory the running user cannot change. ok is false when there is nothing
// to report, so a healthy host shows no extra row.
func PersonaLinksRow(executable string, assigned []string) (row terminalui.DoctorRow, hints []string, ok bool) {
	issues := layout.PersonaLinkDrift(executable, assigned)
	if len(issues) == 0 {
		return terminalui.DoctorRow{}, nil, false
	}
	byDir := map[string][]layout.PersonaLinkIssue{}
	var dirs []string
	for _, issue := range issues {
		if _, seen := byDir[issue.Dir]; !seen {
			dirs = append(dirs, issue.Dir)
		}
		byDir[issue.Dir] = append(byDir[issue.Dir], issue)
	}
	sort.Strings(dirs)
	var parts, commands []string
	unwritable, stale := false, false
	for _, dir := range dirs {
		var items []string
		for _, issue := range byDir[dir] {
			switch issue.State {
			case "missing":
				items = append(items, fmt.Sprintf("%s missing (%s is assigned)", issue.Name, issue.Engine))
			case "stale":
				stale = true
				items = append(items, fmt.Sprintf("%s stale (%s is no longer assigned)", issue.Name, issue.Engine))
			}
			commands = append(commands, issue.FixCommand())
		}
		part := dir + ": " + strings.Join(items, ", ")
		if !byDir[dir][0].Writable {
			unwritable = true
			part += "; not writable by this user, so maintenance cannot repair it"
		}
		parts = append(parts, part)
	}
	hint := "Fix persona links: " + strings.Join(commands, " && ")
	// Maintenance creates every assigned link it can write, but removes one
	// only after the server confirms that engine left the host, so promise
	// the automatic repair for missing links alone.
	if !unwritable && !stale {
		hint += " (the next maintenance run or `cxx update` also creates them)"
	}
	return terminalui.DoctorRow{Label: "Persona links", Tone: terminalui.ToneWarn, Value: strings.Join(parts, "; ")}, []string{hint}, true
}

// AppendPersonaLinksRow adds the persona link row for an engine doctor that
// already holds its signed config.
func AppendPersonaLinksRow(rows *[]terminalui.DoctorRow, hints *[]string, cfg *config.Config) {
	if cfg == nil {
		return
	}
	exe, err := os.Executable()
	if err != nil {
		return
	}
	if row, rowHints, ok := PersonaLinksRow(exe, config.EnabledEngines(cfg.Host, cfg.Engine)); ok {
		*rows = append(*rows, row)
		*hints = append(*hints, rowHints...)
	}
}

// LocalAssignedEngines returns the host engine set from the newest signed
// config on disk, for `cxx doctor`, which must work without the API and even
// when the config of the persona the user typed was already retired. An
// expired config still carries a verified engine list. Nil means unknown.
func LocalAssignedEngines() []string {
	pubkey, err := signing.PublicKey()
	if err != nil {
		return nil
	}
	return localAssignedEnginesWithKey(pubkey)
}

func localAssignedEnginesWithKey(pubkey ed25519.PublicKey) []string {
	var best *config.Config
	var bestIssued time.Time
	for _, engine := range []string{config.EngineCodex, config.EngineClaude, config.EngineGrok, config.EngineKimi} {
		path, err := config.DefaultPathForEngine(engine)
		if err != nil {
			continue
		}
		cfg, err := config.LoadForEngine(path, pubkey, false, engine)
		if err != nil {
			var expired *config.ExpiredError
			if !errors.As(err, &expired) || expired.Config == nil {
				continue
			}
			cfg = expired.Config
		}
		issued, _ := time.Parse(time.RFC3339, strings.TrimSpace(cfg.IssuedAt))
		if best == nil || issued.After(bestIssued) {
			best, bestIssued = cfg, issued
		}
	}
	if best == nil {
		return nil
	}
	return config.EnabledEngines(best.Host, best.Engine)
}
