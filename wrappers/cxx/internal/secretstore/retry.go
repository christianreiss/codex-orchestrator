package secretstore

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/backoff"
	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/communicator"
)

// retryBudget bounds how long one command waits out a transient refusal. A
// restart of the orchestrator's API takes about 20 seconds (feedback f238f982).
var retryBudget = 30 * time.Second

// pause waits for d and reports false when ctx ended first. A seam for tests.
var pause = func(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

var refusalCode = regexp.MustCompile(`^[a-z0-9_.-]{1,64}$`)

// refusal is an HTTP status other than 200. transient says that it can pass on
// its own, unsent that the request provably never ran.
type refusal struct {
	status            int
	detail            string
	transient, unsent bool
	retryAfter        time.Duration
	gaveUp            string
}

// Error puts the detail last: callers cap the length of a diagnostic.
func (r *refusal) Error() string {
	text := fmt.Sprintf("HTTP %d", r.status)
	if r.gaveUp != "" {
		text += " (" + r.gaveUp + ")"
	}
	if r.detail != "" {
		text += " " + r.detail
	}
	return text
}

// do sends req and repeats it until the given time while the refusal is one
// that passes: an API restart, a reconnecting communicator, its in-flight cap.
// With unsentOnly it repeats only a request that provably never ran. Every
// other refusal (kill switch, credentials, a switched-off feature) returns at once.
func do(httpClient *http.Client, req *http.Request, until time.Time, unsentOnly bool) (*http.Response, *refusal, error) {
	ctx, wait := req.Context(), backoff.New(time.Second, 5*time.Second)
	for retried := false; ; retried = true {
		resp, err := httpClient.Do(req)
		if err != nil || resp.StatusCode == http.StatusOK {
			return resp, nil, err
		}
		r := readRefusal(resp)
		if !r.transient || unsentOnly && !r.unsent {
			return nil, r, nil
		}
		left := time.Until(until)
		if r.retryAfter > max(left, 0) {
			r.gaveUp = fmt.Sprintf("the server asks to wait %s, try again then", r.retryAfter)
			return nil, r, nil
		}
		if left <= 0 {
			r.gaveUp = "this usually passes, try again shortly"
			if retried {
				r.gaveUp = fmt.Sprintf("still so after retrying for %s, try again later", retryBudget)
			}
			return nil, r, nil
		}
		if !pause(ctx, min(wait.Next(r.retryAfter), left)) {
			r.gaveUp = "interrupted while waiting to retry"
			return nil, r, nil
		}
		req = req.Clone(ctx)
		if req.Body, err = req.GetBody(); err != nil {
			return nil, nil, err
		}
	}
}

// readRefusal classifies a refusal by status and machine code. A body without a
// code is never quoted: it may be anything, including a reply with a value.
func readRefusal(resp *http.Response) *refusal {
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<10))
	r := &refusal{status: resp.StatusCode, retryAfter: retryAfter(resp.Header)}
	var body struct {
		Code       string          `json:"code"`
		Message    string          `json:"message"`
		Error      json.RawMessage `json:"error"`
		Connection any             `json:"connection"`
	}
	_ = json.Unmarshal(raw, &body)
	if body.Code == "" {
		var nested struct{ Code, Message string }
		_ = json.Unmarshal(body.Error, &nested)
		body.Code, body.Message = nested.Code, nested.Message
	}
	code := body.Code
	if !refusalCode.MatchString(code) {
		code = ""
	}
	r.detail = code
	switch {
	case r.status == http.StatusServiceUnavailable && code == "communicator_unavailable":
		r.unsent = true
		r.transient, r.detail = channelOutage(code, body.Message, body.Connection)
		return r
	case r.status == http.StatusTooManyRequests && code == "communicator_busy":
		r.transient, r.unsent = true, true
	case r.status == http.StatusConflict && code == "communicator_outcome_unknown",
		r.status == http.StatusBadGateway, r.status == http.StatusGatewayTimeout,
		// Without a code: the API is shutting down and runs no handler.
		r.status == http.StatusServiceUnavailable && (code == "" || code == "owner_unavailable"):
		r.transient = true
	}
	if code != "" && body.Message != "" && body.Message != code {
		r.detail += ": " + body.Message
	}
	return r
}

// channelOutage reads why this host's communicator has no control connection.
// The request never left the host. Its own error text is not quoted, because it
// can carry a proxy's answer; the communicator package has fixed wording.
func channelOutage(code, message string, connection any) (bool, string) {
	if strings.HasPrefix(message, code+": communicator handshake rejected: HTTP 503 api_disabled") {
		return false, "api_disabled: API disabled by administrator"
	}
	sentence, fields := communicator.OutageDetails(message, connection)
	if text, ok := strings.CutPrefix(sentence, "Cause: "); ok {
		text, _, _ = strings.Cut(text, "; disconnected ")
		text, _, _ = strings.Cut(text, ". The communicator keeps")
		code += ": " + strings.TrimSuffix(text, ".")
	}
	cause, _ := fields["cause"].(string)
	switch status, _ := fields["handshake_http_status"].(int); {
	case cause == "communicator_disabled", strings.HasPrefix(cause, "tls_"):
		return false, code
	case cause == "handshake_rejected" && status != 0:
		return status == http.StatusTooManyRequests || status == http.StatusBadGateway ||
			status == http.StatusServiceUnavailable || status == http.StatusGatewayTimeout, code
	}
	return true, code
}

// retryAfter reads Retry-After as seconds or as an HTTP date; zero without one.
func retryAfter(header http.Header) time.Duration {
	value := strings.TrimSpace(header.Get("Retry-After"))
	if seconds, err := strconv.ParseUint(value, 10, 31); err == nil {
		return time.Duration(seconds) * time.Second
	}
	if at, err := http.ParseTime(value); err == nil {
		return max(time.Until(at), 0).Round(time.Second)
	}
	return 0
}
