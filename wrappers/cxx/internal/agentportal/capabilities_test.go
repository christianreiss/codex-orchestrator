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
	for _, plane := range []string{"listen", "channel"} {
		bind := BindCapabilities(plane)
		if bind[plane] != true {
			t.Fatalf("%s bind does not name its plane: %v", plane, bind)
		}
		delete(bind, plane)
		if !maps.Equal(bind, launch) {
			t.Fatalf("%s bind = %v, launch = %v", plane, bind, launch)
		}
	}
	BindCapabilities("listen")["scope_protocol_version"] = 0
	if BindCapabilities("listen")["scope_protocol_version"] != float64(1) {
		t.Fatal("a caller changed the shared list")
	}
}
