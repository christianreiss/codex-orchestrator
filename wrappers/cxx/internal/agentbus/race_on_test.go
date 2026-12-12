//go:build race

package agentbus

// raceFlag builds helper binaries the way this test binary was built.
var raceFlag = []string{"-race"}
