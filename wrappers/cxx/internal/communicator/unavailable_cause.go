package communicator

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/christianreiss/codex-orchestrator/wrappers/cxx/internal/operatorerror"
)

// connectionOutage says why and since when the control connection is down. It
// travels in the owner's 503 as "connection" and, validated again, in the
// model-facing MCP error. It holds only a fixed cause, an HTTP status, two
// timestamps and a counter: the owner's error text can carry bytes of a
// proxy's answer or a dial target and never leaves the owner this way.
type connectionOutage struct {
	Cause           string `json:"cause,omitempty"`
	HandshakeStatus int    `json:"handshake_http_status,omitempty"`
	Since           string `json:"disconnected_since,omitempty"`
	LastAttempt     string `json:"last_attempt_at,omitempty"`
	FailedAttempts  int    `json:"failed_attempts,omitempty"`
}

const (
	outageHandshakeRejected = "handshake_rejected"
	outageHandshakeTimeout  = "handshake_timeout"
	outageConnectionLost    = "connection_lost"
	outageOwnerStopping     = "owner_stopping"
	outageDisabled          = "communicator_disabled"
)

// stoppingCause is the 503 text of an owner that closed admission.
const stoppingCause = "communicator is stopping at the server's request"

// outageCauses maps every cause that may be shown to a model to its wording.
// The network and TLS entries are operatorerror.ConnectionCause's discriminators.
var outageCauses = map[string]string{
	outageHandshakeRejected:   "the orchestrator currently refuses the communicator handshake",
	outageHandshakeTimeout:    "the orchestrator does not answer the communicator handshake in time",
	outageConnectionLost:      "the control connection was lost and is being re-established",
	outageOwnerStopping:       "the local communicator owner is stopping; the next call starts its replacement",
	outageDisabled:            "the communicator is disabled in this host's signed config",
	"dns_lookup_failed":       "the orchestrator's host name does not resolve",
	"connection_refused":      "the orchestrator refuses the connection",
	"connection_failed":       "the orchestrator cannot be reached",
	"timeout":                 "the connection to the orchestrator times out",
	"tls_unknown_authority":   "the orchestrator's TLS certificate is not trusted",
	"tls_hostname_mismatch":   "the orchestrator's TLS certificate does not match its host name",
	"tls_certificate_time":    "the orchestrator's TLS certificate is expired or not yet valid",
	"tls_certificate_invalid": "the orchestrator's TLS certificate is invalid",
}

// classifyOutageText recognizes the owner's own fixed failure phrases at the
// start of text, as owners before the structured "connection" field sent them
// in the 503 message. Nothing after the phrase is read except the three status
// digits of a refused handshake.
func classifyOutageText(text string) (cause string, status int) {
	text = strings.TrimPrefix(strings.TrimSpace(text), "communicator_unavailable: ")
	const rejected = "communicator handshake rejected"
	switch {
	case strings.HasPrefix(text, stoppingCause):
		return outageOwnerStopping, 0
	case strings.HasPrefix(text, rejected):
		rest, ok := strings.CutPrefix(text, rejected+": HTTP ")
		if ok && len(rest) >= 3 && (len(rest) == 3 || rest[3] < '0' || rest[3] > '9') {
			for _, digit := range rest[:3] {
				if digit < '0' || digit > '9' {
					return outageHandshakeRejected, 0
				}
				status = status*10 + int(digit-'0')
			}
			if status < 100 || status > 599 {
				status = 0
			}
		}
		return outageHandshakeRejected, status
	case strings.HasPrefix(text, "communicator handshake timeout"):
		return outageHandshakeTimeout, 0
	case strings.HasPrefix(text, "control connection disconnected"):
		return outageConnectionLost, 0
	case strings.HasPrefix(text, "communicator disabled in signed config"):
		return outageDisabled, 0
	}
	return "", 0
}

// outageCause classifies a failed connection attempt. An error it does not
// recognize has no cause: its text is never a fallback.
func outageCause(err error) (string, int) {
	if err == nil {
		return "", 0
	}
	var refused *handshakeRefusal
	if errors.As(err, &refused) {
		if refused.Status >= 100 && refused.Status <= 599 {
			return outageHandshakeRejected, refused.Status
		}
		return outageHandshakeRejected, 0
	}
	if cause, status := classifyOutageText(err.Error()); cause != "" {
		return cause, status
	}
	if cause := operatorerror.ConnectionCause(err); outageCauses[cause] != "" {
		return cause, 0
	}
	return "", 0
}

// noteAttemptFailedLocked records a connection attempt, or a live connection,
// that ended. The outage clock starts with the first failure and runs until
// noteConnectedLocked. s.mu must be held.
func (s *server) noteAttemptFailedLocked(err error, now time.Time) {
	s.conn = nil
	s.failures++
	s.attempting = false
	s.lastAttemptEnd = now
	if s.downSince.IsZero() {
		s.downSince = now
	}
	s.noteFailureLocked(err)
}

// noteConnectedLocked ends the outage. The caller installs the connection.
// s.mu must be held.
func (s *server) noteConnectedLocked(now time.Time) {
	s.fallback = false
	s.lastError = ""
	s.refusal = nil
	s.failures = 0
	s.attempting = false
	s.lastAttemptEnd = now
	s.downSince = time.Time{}
	s.lastCause, s.lastHandshakeStatus = "", 0
}

// outageLocked describes the current outage, or returns nil while a control
// connection exists or nothing has failed yet. s.mu must be held.
func (s *server) outageLocked() *connectionOutage {
	if s.conn != nil || s.failures == 0 && s.downSince.IsZero() && s.lastCause == "" {
		return nil
	}
	outage := &connectionOutage{Cause: s.lastCause, FailedAttempts: s.failures}
	if outage.Cause == outageHandshakeRejected {
		outage.HandshakeStatus = s.lastHandshakeStatus
	}
	if !s.downSince.IsZero() {
		outage.Since = s.downSince.UTC().Format(time.RFC3339)
	}
	if s.failures > 0 && !s.lastAttemptEnd.IsZero() {
		outage.LastAttempt = s.lastAttemptEnd.UTC().Format(time.RFC3339)
	}
	return outage
}

// outageFromUnavailable reads the outage out of a 503 communicator_unavailable
// body for the model-facing MCP error. Each structured field is forwarded only
// when it is exactly what it claims to be; an owner without the "connection"
// field is classified by its fixed message phrases instead.
func outageFromUnavailable(body []byte) connectionOutage {
	var payload struct {
		Error      json.RawMessage `json:"error"`
		Message    json.RawMessage `json:"message"`
		Connection json.RawMessage `json:"connection"`
	}
	_ = json.Unmarshal(body, &payload)
	var outage connectionOutage
	var fields map[string]json.RawMessage
	_ = json.Unmarshal(payload.Connection, &fields)
	var cause string
	if json.Unmarshal(fields["cause"], &cause) == nil && outageCauses[cause] != "" {
		outage.Cause = cause
	}
	var status int
	if json.Unmarshal(fields["handshake_http_status"], &status) == nil && status >= 100 && status <= 599 {
		outage.HandshakeStatus = status
	}
	if outage.Cause == "" {
		var failure struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(payload.Error, &failure)
		var message string
		_ = json.Unmarshal(payload.Message, &message)
		if failure.Message == "" {
			failure.Message = message
		}
		outage.Cause, outage.HandshakeStatus = classifyOutageText(failure.Message)
	}
	if outage.Cause != outageHandshakeRejected {
		outage.HandshakeStatus = 0
	}
	timestamp := func(raw json.RawMessage) string {
		var text string
		if json.Unmarshal(raw, &text) != nil {
			return ""
		}
		at, err := time.Parse(time.RFC3339, text)
		if err != nil {
			return ""
		}
		return at.UTC().Format(time.RFC3339)
	}
	outage.Since = timestamp(fields["disconnected_since"])
	outage.LastAttempt = timestamp(fields["last_attempt_at"])
	var attempts int
	if json.Unmarshal(fields["failed_attempts"], &attempts) == nil && attempts > 0 && attempts <= 1_000_000 {
		outage.FailedAttempts = attempts
	}
	return outage
}

// sentence renders the outage from fixed wording and the validated values, or
// "" when the owner explained nothing.
func (o connectionOutage) sentence() string {
	cause := outageCauses[o.Cause]
	if o.Cause == outageHandshakeRejected && o.HandshakeStatus != 0 {
		cause = fmt.Sprintf("the orchestrator currently answers the communicator handshake with HTTP %d", o.HandshakeStatus)
		switch o.HandshakeStatus {
		case http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			cause += " (its API is restarting or not reachable behind its proxy, as during a deploy)"
		}
	}
	var timing []string
	if o.Cause != outageOwnerStopping {
		if o.Since != "" {
			timing = append(timing, "since "+o.Since)
		}
		if o.LastAttempt != "" {
			timing = append(timing, "last attempt "+o.LastAttempt)
		}
		if o.FailedAttempts == 1 {
			timing = append(timing, "1 failed attempt")
		} else if o.FailedAttempts > 1 {
			timing = append(timing, fmt.Sprintf("%d failed attempts", o.FailedAttempts))
		}
	}
	switch {
	case cause == "" && len(timing) == 0:
		return ""
	case cause == "":
		return "Disconnected " + strings.Join(timing, ", ") + ". The communicator keeps retrying on its own; `cxx communicator status` shows the current state."
	case o.Cause == outageOwnerStopping:
		return "Cause: " + cause + "."
	case len(timing) == 0:
		return "Cause: " + cause + ". The communicator keeps retrying on its own; `cxx communicator status` shows the current state."
	}
	return "Cause: " + cause + "; disconnected " + strings.Join(timing, ", ") + ". The communicator keeps retrying on its own; `cxx communicator status` shows the current state."
}

// data adds the validated outage fields to the MCP error's data object.
func (o connectionOutage) data(data map[string]any) {
	if o.Cause != "" {
		data["cause"] = o.Cause
	}
	if o.HandshakeStatus != 0 {
		data["handshake_http_status"] = o.HandshakeStatus
	}
	if o.Since != "" {
		data["disconnected_since"] = o.Since
	}
	if o.LastAttempt != "" {
		data["last_attempt_at"] = o.LastAttempt
	}
	if o.FailedAttempts != 0 {
		data["failed_attempts"] = o.FailedAttempts
	}
}

// OutageDetails validates a not-sent refusal's outage the way the MCP adapter
// does, for callers that hold the owner's message and its connection object
// separately (cxx-agent, behind the native broker). It returns the sentence in
// fixed wording, or "", and the typed fields; owner text is never returned.
func OutageDetails(message string, connection any) (string, map[string]any) {
	raw, _ := json.Marshal(map[string]any{"message": message, "connection": connection})
	outage := outageFromUnavailable(raw)
	fields := map[string]any{}
	outage.data(fields)
	return outage.sentence(), fields
}
