package agentbus

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The terminal's agent state words are the contract's, not a copy that can
// drift: this reads docs/contracts/agent-states.json from the repository.
func TestAgentStatesMatchTheSharedContract(t *testing.T) {
	path := filepath.Join("..", "..", "..", "..", "docs", "contracts", "agent-states.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("the shared contract is part of the repository: %v", err)
	}
	var contract struct {
		Groups struct {
			AgentState map[string]struct {
				Short string `json:"en_short"`
				Long  string `json:"en_long"`
			} `json:"agent_state"`
		} `json:"groups"`
	}
	if err := json.Unmarshal(raw, &contract); err != nil {
		t.Fatal(err)
	}
	if len(contract.Groups.AgentState) != len(agentStates) {
		t.Fatalf("contract has %d agent states, the terminal %d", len(contract.Groups.AgentState), len(agentStates))
	}
	for code, want := range contract.Groups.AgentState {
		got, ok := agentStates[code]
		if !ok || got.Short != want.Short || got.Long != want.Long {
			t.Errorf("state %q: terminal %+v, contract %+v", code, got, want)
		}
	}
}

// Only presences that mean one contract state map onto it; `online` without
// work and `disabled` are not guessed into Busy or Paused but keep their raw
// code.
func TestRawStatesMapThroughTheContractWithoutGuessing(t *testing.T) {
	for _, tc := range []struct {
		presence string
		work     float64
		word     string
	}{
		{"listening", 0, "Ready"}, {"listening", 2, "Working"}, {"online", 1, "Working"},
		{"resumable", 0, "Ended"}, {"offline", 0, "Offline"},
		{"online", 0, "online"}, {"disabled", 0, "disabled"}, {"bogus\x1b[2J", 0, "bogus2J"}, {"", 0, "unknown"},
	} {
		row := map[string]any{"presence": tc.presence}
		if tc.work > 0 {
			row["accepted_work"] = tc.work
		}
		if got := agentStateWord(agentRowState(row)); got != tc.word {
			t.Errorf("presence %q work %v = %q, want %q", tc.presence, tc.work, got, tc.word)
		}
	}
}

func TestAgentListTextOpensWithTheSummary(t *testing.T) {
	var out bytes.Buffer
	writeAgentListText(&out, map[string]any{"addresses": []any{
		map[string]any{"name": "(Ada) Task", "engine": "claude", "fqdn": "ws01.example.org", "presence": "listening"},
		map[string]any{"alias": "build", "engine": "codex", "fqdn": "ci01.example.org", "presence": "offline"},
		map[string]any{"alias": "review", "engine": "grok", "fqdn": "ci01.example.org", "presence": "online"},
		map[string]any{"alias": "night", "engine": "kimi", "fqdn": "ci02.example.org", "presence": "disabled"},
	}})
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if lines[0] != "4 agents: 1 ready · 1 offline · 1 disabled · 1 online" || !strings.Contains(lines[1], "Ready") || !strings.Contains(lines[2], "Offline") || !strings.Contains(lines[3], "online") || !strings.Contains(lines[4], "disabled") {
		t.Fatalf("unexpected text:\n%s", out.String())
	}
	if strings.Contains(out.String(), "Busy") || strings.Contains(out.String(), "Paused") {
		t.Fatalf("a raw presence was guessed into a contract state:\n%s", out.String())
	}
}

// Pipes, scripts and an explicit --json keep the raw server answer.
func TestAgentListStaysJSONOffATerminal(t *testing.T) {
	if wantsAgentText(&bytes.Buffer{}, false) {
		t.Fatal("a buffer is not a terminal")
	}
	if wantsAgentText(os.Stdout, true) {
		t.Fatal("--json must stay raw even on a terminal")
	}
}
