package quotaadvice

import (
	"os"
	"strings"
	"testing"
)

// Wiring matters here: otherwise a failed agent exit looks like a failed
// launch and the dispatcher can offer an unintended second agent session.
func TestBothLifecyclesArmOnlyTheFinalAgentLaunch(t *testing.T) {
	for _, engine := range []string{"codex", "claude"} {
		t.Run(engine, func(t *testing.T) {
			data, err := os.ReadFile("../persona/" + engine + "/lifecycle/run.go")
			if err != nil {
				t.Fatal(err)
			}
			source := string(data)
			choice := strings.Index(source, "quotaadvice.BeforeStart(")
			portal := strings.Index(source, "agentportal.StartConnection(")
			arm := strings.Index(source, "quotaadvice.ArmLaunch(ctx)")
			capture := strings.Index(source, engine+".RunCapture")
			if choice < 0 || portal < choice || arm < portal || capture < arm || strings.Count(source, "quotaadvice.ArmLaunch(ctx)") != 1 {
				t.Fatalf("choice/portal/arm/child boundary = %d/%d/%d/%d", choice, portal, arm, capture)
			}
		})
	}
}

func TestGrokAndKimiChooseAfterLeaseAndBeforeIdentity(t *testing.T) {
	for _, engine := range []string{"grok", "kimi"} {
		data, err := os.ReadFile("../app/" + engine + "/main.go")
		if err != nil {
			t.Fatal(err)
		}
		_, code, exists := strings.Cut(string(data), "func run(ctx context.Context")
		if !exists {
			t.Fatal("missing " + engine + " run entry")
		}
		lease := strings.Index(code, "defer release()")
		choice := strings.Index(code, "quotaadvice.BeforeStart(ctx, cfg, lease.LaunchAdvice()")
		identity := strings.Index(code, "agentportal.StartConnection(")
		arm := strings.Index(code, "quotaadvice.ArmLaunch(activityCtx)")
		mark := strings.Index(code, "quotaadvice.MarkStarted(ctx)")
		child := strings.Index(code, "err := cmd.Start()")
		if lease < 0 || choice < lease || identity < choice || arm < identity || child < arm || mark < child {
			t.Errorf("%s boundaries: lease=%d choice=%d identity=%d arm=%d child=%d started=%d", engine, lease, choice, identity, arm, child, mark)
		}
	}
}
