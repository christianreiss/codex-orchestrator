package accountpool

import (
	"context"
	"testing"
)

// A launch that can only restart its backend says so on the commit (and on
// the repeated commit that reports an unfinished write), so the server words
// the session notice for a restart. Live and mode-less launches send nothing.
func TestCommitCarriesRestartSwitchMode(t *testing.T) {
	ok := `{"account_id":7,"verification_state":"verified","auth":{"tokens":{}}}`
	for _, tc := range []struct {
		modes []string
		want  any
	}{
		{nil, nil},
		{[]string{SwitchModeLive}, nil},
		{[]string{SwitchModeLive, SwitchModeRestart}, nil},
		{[]string{SwitchModeRestart}, SwitchModeRestart},
	} {
		c := boundContext(t)
		c.SwitchModes = tc.modes
		client := &beatClient{responses: []string{ok, ok}}
		d := SwitchDirective{AccountID: 7, BindingGeneration: 2, Urgent: true}
		if _, err := c.CommitSwitch(context.Background(), client, d); err != nil {
			t.Fatal(err)
		}
		if err := c.ReportUnfinishedSwitch(context.Background(), client, d); err != nil {
			t.Fatal(err)
		}
		for i, body := range client.bodies {
			if got := body["switch_mode"]; got != tc.want {
				t.Fatalf("modes %v request %d: switch_mode = %v, want %v", tc.modes, i, got, tc.want)
			}
		}
		if client.bodies[1]["credential_write"] != "unfinished" {
			t.Fatalf("second request is not the unfinished report: %v", client.bodies[1])
		}
	}
}
