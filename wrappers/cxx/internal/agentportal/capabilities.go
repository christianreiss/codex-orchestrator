package agentportal

import (
	_ "embed"
	"encoding/json"
	"maps"
)

// capabilities.json is the one list of the protocol versions this binary
// speaks. The server's tests read the same file (adapter-capabilities.test.ts).
//
//   - session: every registration and bind of a native session. A bind replaces
//     what the server stored, so a missing entry switches that feature off.
//   - launch: facts only the launch itself can state.
//   - relay: the headless worker and the host daemon.
//
//go:embed capabilities.json
var capabilitiesJSON []byte

var capabilityList = func() (list struct{ Session, Launch, Relay map[string]any }) {
	if err := json.Unmarshal(capabilitiesJSON, &list); err != nil {
		panic(err)
	}
	return list
}()

// LaunchCapabilities describes a newly registered native session.
func LaunchCapabilities() map[string]any {
	out := maps.Clone(capabilityList.Session)
	maps.Copy(out, capabilityList.Launch)
	return out
}

// BindCapabilities describes a session whose messages now arrive through plane,
// "listen" or "channel".
func BindCapabilities(plane string) map[string]any {
	out := maps.Clone(capabilityList.Session)
	out[plane] = true
	return out
}

// RelayCapabilities describes a headless relay.
func RelayCapabilities() map[string]any { return maps.Clone(capabilityList.Relay) }
