package agentportal

import (
	"maps"
	"testing"
)

// The server replaces the stored capabilities on every bind. A bind that leaves
// one of the launch's protocols out switches it off for the running session.
func TestEveryBindRepeatsTheProtocolsOfTheLaunch(t *testing.T) {
	launch := LaunchCapabilities()
	maps.DeleteFunc(launch, func(key string, _ any) bool { _, only := capabilityList.Launch[key]; return only })
	bind := ListenCapabilities()
	if bind["listen"] != true {
		t.Fatalf("listen bind does not name its plane: %v", bind)
	}
	delete(bind, "listen")
	if !maps.Equal(bind, launch) {
		t.Fatalf("listen bind = %v, launch = %v", bind, launch)
	}
	ListenCapabilities()["scope_protocol_version"] = 0
	if ListenCapabilities()["scope_protocol_version"] != float64(1) {
		t.Fatal("a caller changed the shared list")
	}
}
