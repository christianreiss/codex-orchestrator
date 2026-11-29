package accountpool

import (
	"context"
	"errors"
	"testing"
)

type adoptedErr struct {
	status  int
	message string
}

func (e adoptedErr) Error() string         { return e.message }
func (e adoptedErr) HTTPStatus() int       { return e.status }
func (e adoptedErr) ServerMessage() string { return e.message }

type adoptedClient struct {
	calls int
	body  map[string]any
	err   error
}

func (c *adoptedClient) JSON(_ context.Context, _, path string, in, _ any, _ int) error {
	if path != "/auth/sessions/adopted" {
		return errors.New("unexpected path " + path)
	}
	c.calls++
	c.body = in.(map[string]any)
	return c.err
}

func TestReportAdoptedSendsTheBindingAndStopsOnAServerWithoutTheRoute(t *testing.T) {
	c := &Context{Engine: "claude", SessionID: "lease-1"}
	client := &adoptedClient{}
	if err := c.ReportAdopted(context.Background(), client, 9, 4, AdoptedRequest); err != nil {
		t.Fatal(err)
	}
	if b := client.body; b["engine"] != "claude" || b["session_id"] != "lease-1" || b["account_id"] != int64(9) || b["binding_generation"] != int64(4) || b["evidence"] != AdoptedRequest {
		t.Fatalf("body: %v", b)
	}
	// "not found" for this session is an answer, not a missing route.
	client.err = adoptedErr{404, "Session not found"}
	if err := c.ReportAdopted(context.Background(), client, 9, 4, AdoptedRequest); err == nil || errors.Is(err, ErrAdoptedUnsupported) {
		t.Fatalf("session 404: %v", err)
	}
	client.err = adoptedErr{404, "Route not found"}
	if err := c.ReportAdopted(context.Background(), client, 9, 4, AdoptedRequest); !errors.Is(err, ErrAdoptedUnsupported) {
		t.Fatalf("missing route: %v", err)
	}
	calls := client.calls
	if err := c.ReportAdopted(context.Background(), client, 9, 5, AdoptedRequest); !errors.Is(err, ErrAdoptedUnsupported) || client.calls != calls {
		t.Fatal("a server without the route was asked again")
	}
	if err := (&Context{Engine: "claude"}).ReportAdopted(context.Background(), &adoptedClient{}, 9, 4, AdoptedRequest); err == nil {
		t.Fatal("reported without a session")
	}
}

// The server takes binding_generation >= 1 and an evidence word matching
// `^[a-z][a-z_]{0,31}$` (live-switch-gate.test.ts answers 422 otherwise):
// every evidence constant fits, a report without a generation is not sent,
// and a word the server could not take is left out.
func TestReportAdoptedSendsOnlyWhatTheServerTakes(t *testing.T) {
	for _, evidence := range []string{AdoptedRequest, AdoptedReload, AdoptedReattach, AdoptedPrincipal, AdoptedResume} {
		if !adoptionEvidencePattern.MatchString(evidence) {
			t.Fatalf("evidence %q does not fit the server's pattern", evidence)
		}
	}
	for engine, evidence := range map[string]string{"claude": AdoptedReload, "codex": AdoptedReattach, "grok": AdoptedPrincipal, "kimi": AdoptedResume} {
		c := &Context{Engine: engine, SessionID: "lease-1"}
		client := &adoptedClient{}
		if err := c.ReportAdopted(context.Background(), client, 9, 0, evidence); !errors.Is(err, ErrAdoptedNoGeneration) || client.calls != 0 || !AdoptedReportSettled(err) {
			t.Fatalf("%s generation 0: err=%v calls=%d", engine, err, client.calls)
		}
		if err := c.ReportAdopted(context.Background(), client, 9, 2, "Not A Word!"); err != nil {
			t.Fatal(err)
		}
		if _, sent := client.body["evidence"]; sent || client.body["binding_generation"] != int64(2) {
			t.Fatalf("%s body: %v", engine, client.body)
		}
		if err := c.ReportAdopted(context.Background(), client, 9, 2, evidence); err != nil || client.body["evidence"] != evidence || client.body["engine"] != engine {
			t.Fatalf("%s body: %v err=%v", engine, client.body, err)
		}
	}
}
