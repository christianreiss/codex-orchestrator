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

func TestRawStatesMapThroughTheContract(t *testing.T) {
	for _, tc := range []struct{ presence, activity, word string }{
		{"listening", "", "Ready"}, {"listening", "working", "Working"}, {"online", "", "Busy · messages wait"},
		{"online", "working", "Working"}, {"resumable", "", "Ended"}, {"offline", "", "Offline"}, {"disabled", "", "Paused · can't take messages"},
		{"bogus", "", "Unknown"},
	} {
		if got := agentStateWord(agentStateFromPresence(tc.presence, tc.activity)); got != tc.word {
			t.Errorf("presence %q activity %q = %q, want %q", tc.presence, tc.activity, got, tc.word)
		}
	}
	for raw, want := range map[string]string{"idle": "Ready", "working": "Working", "waiting": "Needs you", "unknown": "Unknown"} {
		if got := agentStateWord(raw); got != want {
			t.Errorf("activity %q = %q, want %q", raw, got, want)
		}
	}
}

func TestAgentListTextOpensWithTheSummary(t *testing.T) {
	var out bytes.Buffer
	writeAgentListText(&out, map[string]any{"addresses": []any{
		map[string]any{"name": "(Claudia) Task", "engine": "claude", "fqdn": "biest", "presence": "listening"},
		map[string]any{"alias": "build", "engine": "codex", "fqdn": "docker03", "presence": "offline"},
	}})
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if lines[0] != "2 agents: 1 ready · 1 offline" || !strings.Contains(lines[1], "Ready") || !strings.Contains(lines[2], "Offline") {
		t.Fatalf("unexpected text:\n%s", out.String())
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
