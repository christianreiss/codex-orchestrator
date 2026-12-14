package agentbus

import (
	"fmt"
	"io"
	"os"
	"sort"
	"strings"

	"golang.org/x/term"
)

// agentStates is the terminal's copy of the "agent_state" group of
// docs/contracts/agent-states.json, the one vocabulary the web console and the
// phone app already share. A parity test holds this table against the file, so
// the words cannot drift.
var agentStates = map[string]struct{ Short, Long string }{
	"working":  {"Working", "Working {duration}"},
	"ready":    {"Ready", "Ready"},
	"busy":     {"Busy · messages wait", "Busy · messages wait"},
	"paused":   {"Paused · can't take messages", "Paused · can't take messages"},
	"sleeping": {"Sleeping · wakes on message", "Sleeping · wakes on message"},
	"offline":  {"Offline", "Offline · last seen {time}"},
	"ended":    {"Ended", "Ended"},
}

// agentRowState maps one `agent_list` address row onto a contract code. The
// row carries the server's raw presence (listening, online, resumable,
// offline, disabled) and, from the host inventory, accepted_work; only some
// of them mean one contract state without a guess:
//
//	listening                        -> ready
//	listening/online + accepted work -> working
//	resumable                        -> ended
//	offline                          -> offline
//
// `online` without work is Busy or Paused in the contract and the row cannot
// say which; `disabled` has no contract word. Both, and any code this wrapper
// does not know, return "" with the raw presence, which the list prints as it
// is instead of a guess.
func agentRowState(row map[string]any) (code, raw string) {
	raw = strings.TrimSpace(firstString(row, "presence"))
	switch raw {
	case "listening", "online":
		if work, _ := row["accepted_work"].(float64); work > 0 {
			return "working", raw
		}
		if raw == "listening" {
			return "ready", raw
		}
	case "resumable":
		return "ended", raw
	case "offline":
		return "offline", raw
	}
	return "", raw
}

// agentStateWord is the contract's word for a code; an unmapped row keeps its
// raw presence, or "unknown" when it has none.
func agentStateWord(code, raw string) string {
	if state, ok := agentStates[code]; ok {
		return state.Short
	}
	if raw = cleanRaw(raw); raw != "" {
		return raw
	}
	return "unknown"
}

// cleanRaw keeps a raw server code printable: letters, digits, '_' and '-'.
func cleanRaw(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9', r == '_', r == '-':
			return r
		}
		return -1
	}, s)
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
		word := agentStateWord(agentRowState(row))
		counts[word]++
		name := firstString(row, "name", "alias", "address")
		lines = append(lines, line{name, firstString(row, "engine"), word, firstString(row, "fqdn")})
	}
	if len(lines) == 0 {
		fmt.Fprintln(w, "No agents listed.")
		return
	}
	var parts []string
	for _, code := range []string{"working", "ready", "busy", "paused", "sleeping", "offline", "ended"} {
		word := agentStates[code].Short
		if n := counts[word]; n > 0 {
			parts = append(parts, fmt.Sprintf("%d %s", n, strings.ToLower(word)))
			delete(counts, word)
		}
	}
	// Raw presence codes the contract has no word for, in a stable order.
	var rest []string
	for word := range counts {
		rest = append(rest, word)
	}
	sort.Strings(rest)
	for _, word := range rest {
		parts = append(parts, fmt.Sprintf("%d %s", counts[word], word))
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
