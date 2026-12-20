package agentportal

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Tests in this package never probe a real Claude CLI for its version: the
// hook set is deterministic unless a test asks for PostModelSwitch.
func init() { modelSwitchHookSupported = func() bool { return false } }

func pluginHookCommands(t *testing.T, receiver bool) map[string][]string {
	t.Helper()
	dir := t.TempDir()
	t.Setenv(envSocket, filepath.Join(dir, "portal.sock"))
	t.Setenv(envSessionID, "session")
	t.Setenv(channelPolicyDirEnv, filepath.Join(dir, "managed"))
	var err error
	if receiver {
		_, err = ClaudeReceiverArgs(nil)
	} else {
		_, err = ClaudeAgentArgs(nil)
	}
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, PluginName, "hooks", "hooks.json"))
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Hooks map[string][]struct {
			Hooks []struct{ Command string }
		}
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatal(err)
	}
	out := map[string][]string{}
	for event, entries := range parsed.Hooks {
		for _, entry := range entries {
			for _, hook := range entry.Hooks {
				out[event] = append(out[event], hook.Command[strings.LastIndex(hook.Command, " agent ")+len(" agent "):])
			}
		}
	}
	return out
}

// PostModelSwitch is registered for the account gate only where the native
// CLI has the event: an older Claude Code drops the whole plugin hooks.json
// on an event key it does not know (2.1.220), which would cost every gate,
// watchdog and receiver hook of the launch.
func TestPostModelSwitchHookOnlyForCapableCLI(t *testing.T) {
	for _, supported := range []bool{false, true} {
		for _, receiver := range []bool{false, true} {
			old := modelSwitchHookSupported
			modelSwitchHookSupported = func() bool { return supported }
			hooks := pluginHookCommands(t, receiver)
			modelSwitchHookSupported = old
			got, registered := hooks[ModelSwitchEvent]
			if registered != supported {
				t.Fatalf("supported=%v receiver=%v: PostModelSwitch registered=%v (%v)", supported, receiver, registered, hooks)
			}
			if supported && (len(got) != 1 || got[0] != "account-gate") {
				t.Fatalf("PostModelSwitch runs %v, want only the account gate", got)
			}
			// The gate always sees SessionStart (it carries the model), in
			// attended launches too.
			gate := false
			for _, command := range hooks["SessionStart"] {
				gate = gate || command == "account-gate"
			}
			if !gate {
				t.Fatalf("receiver=%v: SessionStart without the account gate: %v", receiver, hooks["SessionStart"])
			}
		}
	}
}

// An unknown native version (no CLI, a failed probe) registers nothing new.
func TestModelSwitchFloorRejectsUnknownVersions(t *testing.T) {
	for version, want := range map[string]bool{"unknown": false, "": false, "2.1.220": false, "2.1.262": false, "2.1.263": true, "2.1.352 (Claude Code)": true, "3.0.0": true} {
		if got := nativeVersionHasModelSwitch(version); got != want {
			t.Errorf("%q: %v, want %v", version, got, want)
		}
	}
}
