package agentbus

import (
	"fmt"
	"io"
	"os"
	"strings"

	"golang.org/x/term"
)

// agentStates is the terminal's copy of the "agent_state" group of
// docs/contracts/agent-states.json, the one vocabulary the web console and the
// phone app already share. A parity test holds this table against the file, so
// the words cannot drift. Codes are the contract's; the server's raw presence
// and activity codes map onto them below, and an unknown raw code reads
// "Unknown" rather than a guess.
var agentStates = map[string]struct{ Short, Long string }{
	"working":  {"Working", "Working {duration}"},
	"ready":    {"Ready", "Ready"},
	"busy":     {"Busy · messages wait", "Busy · messages wait"},
	"paused":   {"Paused · can't take messages", "Paused · can't take messages"},
	"sleeping": {"Sleeping · wakes on message", "Sleeping · wakes on message"},
	"offline":  {"Offline", "Offline · last seen {time}"},
	"ended":    {"Ended", "Ended"},
}

// agentStateFromPresence maps an address presence (`agent_list` rows) and,
// when the row carries one, the agent's reported activity onto a contract
// code. Activity wins over presence only while the address is present.
func agentStateFromPresence(presence, activity string) string {
	switch presence {
	case "listening":
		if activity == "working" {
			return "working"
		}
		return "ready"
	case "online":
		// A wrapper is behind the address but not listening: the server
		// holds messages until it is free.
		if activity == "working" {
			return "working"
		}
		return "busy"
	case "resumable":
		return "ended"
	case "offline":
		return "offline"
	case "disabled":
		return "paused"
	}
	return ""
}

// agentStateWord is the words for one state code. It also reads the raw
// activity codes of activity.go: idle is Ready, and waiting (an agent blocked
// on the operator) is the section "Needs you" of the same contract.
func agentStateWord(code string) string {
	switch code {
	case "waiting":
		return "Needs you"
	case "idle":
		code = "ready"
	}
	if state, ok := agentStates[code]; ok {
		return state.Short
	}
	return "Unknown"
}

// agentRowState is the contract code of one `agent_list` address row.
func agentRowState(row map[string]any) string {
	presence, _ := row["presence"].(string)
	activity := ""
	if a, ok := row["activity"].(map[string]any); ok {
		activity, _ = a["state"].(string)
	}
	if code := agentStateFromPresence(presence, activity); code != "" {
		return code
	}
	return ""
}

// writeAgentListText prints a verdict-first summary and one row per agent.
// --json stays the raw server answer; this is the view for a person at a
// terminal.
func writeAgentListText(w io.Writer, out map[string]any) {
	rows, _ := out["addresses"].([]any)
	counts := map[string]int{}
	type line struct{ name, engine, state, host string }
	lines := make([]line, 0, len(rows))
	for _, raw := range rows {
		row, ok := raw.(map[string]any)
		if !ok {
			continue
		}
		code := agentRowState(row)
		counts[code]++
		name := firstString(row, "name", "alias", "address")
		lines = append(lines, line{name, firstString(row, "engine"), agentStateWord(code), firstString(row, "fqdn")})
	}
	if len(lines) == 0 {
		fmt.Fprintln(w, "No agents listed.")
		return
	}
	var parts []string
	for _, code := range []string{"working", "ready", "busy", "paused", "sleeping", "offline", "ended", ""} {
		if n := counts[code]; n > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", n, strings.ToLower(agentStateWord(code))))
		}
	}
	fmt.Fprintf(w, "%d agents: %s\n", len(lines), strings.Join(parts, " · "))
	width := [3]int{}
	for _, l := range lines {
		width[0], width[1], width[2] = max(width[0], len([]rune(l.name))), max(width[1], len(l.engine)), max(width[2], len([]rune(l.state)))
	}
	for _, l := range lines {
		fmt.Fprintf(w, "%s  %s  %s  %s\n", pad(l.name, width[0]), pad(l.engine, width[1]), pad(l.state, width[2]), l.host)
	}
}

func firstString(row map[string]any, keys ...string) string {
	for _, key := range keys {
		if s, ok := row[key].(string); ok && strings.TrimSpace(s) != "" {
			return strings.TrimSpace(s)
		}
	}
	return ""
}

func pad(s string, width int) string {
	if n := len([]rune(s)); n < width {
		return s + strings.Repeat(" ", width-n)
	}
	return s
}

// wantsAgentText reports a person at a terminal who did not ask for --json.
// Pipes, scripts and agents keep the raw JSON they always got.
func wantsAgentText(w io.Writer, jsonAsked bool) bool {
	if jsonAsked {
		return false
	}
	f, ok := w.(*os.File)
	return ok && term.IsTerminal(int(f.Fd()))
}
