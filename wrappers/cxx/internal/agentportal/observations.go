package agentportal

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// WatchdogObservationHeader names one failed native turn on a watchdog
// activity report sent to this broker. The Codex receiver derives it from the
// native turn id, a hook from its payload; retries and the broker's replays
// keep it. It never travels upstream: the server's activity schema is strict
// and would refuse an unknown field (docs/interface-clx.md, quota evidence).
const WatchdogObservationHeader = "X-Cxx-Watchdog-Observation"

// WatchdogObservationID is the stable observation identity of its parts
// (engine, native session, turn or hook event, ...): 32 lowercase hex digits.
func WatchdogObservationID(parts ...string) string {
	h := sha256.New()
	for _, part := range parts {
		h.Write([]byte(part))
		h.Write([]byte{0})
	}
	return hex.EncodeToString(h.Sum(nil))[:32]
}

var observationIDPattern = regexp.MustCompile(`^[a-f0-9]{32}$`)

const (
	accountBindingOp = "binding"
	// Bounds of the spool: evidence older than a day says nothing a reading
	// would not, and one session never needs more than a handful of reports.
	observationMaxAge   = 24 * time.Hour
	observationMaxCount = 32
	observationSettled  = time.Hour
	observationTimeout  = 10 * time.Second
)

// observationRetryBase is the first replay delay after a failed report; it
// doubles up to a minute while reports stay unacknowledged.
var observationRetryBase = time.Second

type accountBinding struct {
	AccountID  int64
	Generation int64
}

// watchdogObservation is one failed native turn as the broker persisted it:
// classification, quota bit, reset and the binding it ran on, nothing else.
// No credential, prompt or provider wording is part of it.
type watchdogObservation struct {
	Version                int    `json:"version"`
	ID                     string `json:"observation_id"`
	SessionID              string `json:"session_id"`
	Engine                 string `json:"engine"`
	NativeSessionID        string `json:"native_session_id,omitempty"`
	Failure                string `json:"failure"`
	QuotaLimit             bool   `json:"quota_limit,omitempty"`
	RetryNotBefore         string `json:"retry_not_before,omitempty"`
	TerminationUnconfirmed bool   `json:"termination_unconfirmed,omitempty"`
	LastProgressAt         string `json:"last_progress_at"`
	AccountID              int64  `json:"account_id,omitempty"`
	BindingGeneration      int64  `json:"binding_generation"`
	ObservedAt             string `json:"observed_at"`
}

// watchdogFeatures are the watchdog wire features a server advertised
// (server 2026-11-29, cxx 0.9.223). failureAccount (failure_account_v1): the
// activity and Finish schemas take `failure: "auth"` and a report stamped
// with the `account_id` / `binding_generation` of the run that failed.
// observation (watchdog_observation_v1): activity takes `observation_id`
// and dedupes by it; Finish applies `watchdog_observation`. known: a
// watchdog snapshot was read, so failureAccount is an answer, not a default
// (the registration answer carries only watchdog_observation_v1). An older
// server's strict activity schema refuses every one of these fields, so
// none is sent before the server said so.
type watchdogFeatures struct {
	observation    bool
	failureAccount bool
	known          bool
}

func (f watchdogFeatures) merge(o watchdogFeatures) watchdogFeatures {
	return watchdogFeatures{observation: f.observation || o.observation, failureAccount: f.failureAccount || o.failureAccount, known: f.known || o.known}
}

// features of a watchdog snapshot: a snapshot answers for both flags.
func (s watchdogSnapshot) features() watchdogFeatures {
	return watchdogFeatures{observation: s.WatchdogObservationV1, failureAccount: s.FailureAccountV1, known: !s.ServerTime.IsZero()}
}

// noteWatchdogFeatures records features the server advertised. They only
// accumulate: the state-stream view and older frames do not carry them.
func (s *Session) noteWatchdogFeatures(f watchdogFeatures) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.watchdogFeatures = s.watchdogFeatures.merge(f)
	s.mu.Unlock()
}

func (s *Session) features() watchdogFeatures {
	if s == nil {
		return watchdogFeatures{}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.watchdogFeatures
}

// refuseWatchdogFeatures forgets the features after the server refused a
// report that used them (a server rolled back under a running session).
func (s *Session) refuseWatchdogFeatures() {
	s.mu.Lock()
	s.watchdogFeatures = watchdogFeatures{known: true}
	s.mu.Unlock()
}

// watchdogFeatures returns what the server takes on a failure report. Until
// a snapshot answered (a launch on the state stream never reads one, and
// the SSE feed may not have delivered yet) it asks for one: the read-only
// `agent-messaging/watchdog/get`, which every server since 0.9.36 has. A
// failed probe leaves the report at the legacy shape.
func (b *Broker) watchdogFeatures(ctx context.Context) watchdogFeatures {
	if f := b.session.features(); f.known {
		return f
	}
	probeCtx, cancel := context.WithTimeout(ctx, observationTimeout)
	defer cancel()
	var snapshot watchdogSnapshot
	if err := b.session.bridgeJSON(probeCtx, http.MethodPost, "/host/agent-sessions/"+url.PathEscape(b.session.ID)+"/agent-messaging/watchdog/get", map[string]any{}, &snapshot); err == nil && !snapshot.ServerTime.IsZero() {
		b.session.noteWatchdogFeatures(snapshot.features())
	}
	return b.session.features()
}

// wireFailure is the failure value a server with f takes: `auth` (a login
// the provider rejected) is `blocked` for a server without
// failure_account_v1, as before the value existed.
func wireFailure(failure string, f watchdogFeatures) string {
	if failure == "auth" && !f.failureAccount {
		return "blocked"
	}
	return failure
}

// stamped reports whether the observation knows the run it failed on.
func (o watchdogObservation) stamped() bool {
	return o.AccountID > 0 && o.BindingGeneration > 0
}

// activityBody is exactly the strict watchdog activity contract of a server
// with features f.
func (o watchdogObservation) activityBody(f watchdogFeatures) map[string]any {
	body := map[string]any{"last_progress_at": o.LastProgressAt, "failure": wireFailure(o.Failure, f)}
	if f.failureAccount {
		// Positive integers only: the schema refuses 0 (unknown).
		if o.AccountID > 0 {
			body["account_id"] = o.AccountID
		}
		if o.BindingGeneration > 0 {
			body["binding_generation"] = o.BindingGeneration
		}
	}
	if f.observation {
		body["observation_id"] = o.ID
	}
	if o.NativeSessionID != "" {
		body["native_session_id"] = o.NativeSessionID
	}
	if o.RetryNotBefore != "" {
		body["retry_not_before"] = o.RetryNotBefore
	}
	if o.QuotaLimit {
		body["quota_limit"] = true
	}
	if o.TerminationUnconfirmed {
		body["termination_unconfirmed"] = true
	}
	return body
}

// finishBody is the observation Finish carries when no report was
// acknowledged; FinishContext sends it only to a server with
// watchdog_observation_v1, which applies it as the activity report it stands
// for (interface-api.md, Failure observations).
func (o watchdogObservation) finishBody(f watchdogFeatures) map[string]any {
	body := map[string]any{"observation_id": o.ID, "engine": o.Engine, "failure": wireFailure(o.Failure, f), "observed_at": o.ObservedAt, "binding_generation": o.BindingGeneration}
	if o.LastProgressAt != "" {
		body["last_progress_at"] = o.LastProgressAt
	}
	if o.TerminationUnconfirmed {
		body["termination_unconfirmed"] = true
	}
	if o.NativeSessionID != "" {
		body["native_session_id"] = o.NativeSessionID
	}
	if o.QuotaLimit {
		body["quota_limit"] = true
	}
	if o.RetryNotBefore != "" {
		body["retry_not_before"] = o.RetryNotBefore
	}
	if o.AccountID > 0 {
		body["account_id"] = o.AccountID
	}
	return body
}

// activityFailures are the classifications a report may carry to the
// broker. `auth` (cxx 0.9.223) is sent upstream only to a server with
// failure_account_v1 (wireFailure).
var activityFailures = map[string]bool{"capacity": true, "crash": true, "hang": true, "user_stop": true, "blocked": true, "auth": true}

// parseObservation accepts only a report that is exactly the activity
// contract with a failure. Anything else passes through unchanged, so the
// server keeps answering it as before.
func parseObservation(raw []byte) (watchdogObservation, bool) {
	var fields map[string]json.RawMessage
	if json.Unmarshal(raw, &fields) != nil {
		return watchdogObservation{}, false
	}
	for key := range fields {
		switch key {
		case "last_progress_at", "failure", "native_session_id", "retry_not_before", "quota_limit", "termination_unconfirmed":
		default:
			return watchdogObservation{}, false
		}
	}
	var in struct {
		LastProgressAt string `json:"last_progress_at"`
		Failure        string `json:"failure"`
		NativeID       string `json:"native_session_id"`
		Retry          string `json:"retry_not_before"`
		Quota          bool   `json:"quota_limit"`
		Unconfirmed    bool   `json:"termination_unconfirmed"`
	}
	if json.Unmarshal(raw, &in) != nil || !activityFailures[in.Failure] || len(in.NativeID) > 200 {
		return watchdogObservation{}, false
	}
	if _, err := time.Parse(time.RFC3339Nano, in.LastProgressAt); err != nil {
		return watchdogObservation{}, false
	}
	if in.Retry != "" {
		if _, err := time.Parse(time.RFC3339Nano, in.Retry); err != nil {
			return watchdogObservation{}, false
		}
	}
	return watchdogObservation{Version: 1, Failure: in.Failure, NativeSessionID: in.NativeID, RetryNotBefore: in.Retry,
		QuotaLimit: in.Quota, TerminationUnconfirmed: in.Unconfirmed, LastProgressAt: in.LastProgressAt}, true
}

// observationRoot is ~/.cxx/receipts/<server>/watchdog-observations, next to
// the provider-release receipts of the same server.
func observationRoot(base string) (string, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256([]byte(strings.TrimRight(base, "/")))
	return filepath.Join(home, ".cxx", "receipts", hex.EncodeToString(digest[:16]), "watchdog-observations"), nil
}

func (b *Broker) observationDir() string {
	root, err := observationRoot(b.session.BaseURL)
	if err != nil {
		return ""
	}
	digest := sha256.Sum256([]byte(b.session.ID))
	return filepath.Join(root, hex.EncodeToString(digest[:16]))
}

// persistObservation writes the record mode 0600 by atomic rename. A disk
// failure leaves the in-memory copy, which this broker still replays.
func (b *Broker) persistObservation(o watchdogObservation) {
	dir := b.observationDir()
	if dir == "" || os.MkdirAll(dir, 0o700) != nil {
		return
	}
	raw, err := json.Marshal(o)
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(dir, ".pending-")
	if err != nil {
		return
	}
	name := tmp.Name()
	defer os.Remove(name)
	if err = tmp.Chmod(0o600); err == nil {
		if _, err = tmp.Write(raw); err == nil {
			err = tmp.Sync()
		}
	}
	if closeErr := tmp.Close(); err == nil && closeErr == nil {
		_ = os.Rename(name, filepath.Join(dir, o.ID+".json"))
	}
}

func (b *Broker) removeObservationFile(id string) {
	if dir := b.observationDir(); dir != "" {
		_ = os.Remove(filepath.Join(dir, id+".json"))
	}
}

// loadObservations sweeps records past their age from every session of this
// server and resumes this session's own (a supervisor that restarted under
// the same session id). It reports whether any of those are pending.
func (b *Broker) loadObservations() bool {
	root, err := observationRoot(b.session.BaseURL)
	if err != nil {
		return false
	}
	own := b.observationDir()
	sessions, _ := os.ReadDir(root)
	for _, session := range sessions {
		dir := filepath.Join(root, session.Name())
		files, _ := os.ReadDir(dir)
		for _, file := range files {
			path := filepath.Join(dir, file.Name())
			info, err := file.Info()
			if err != nil || time.Since(info.ModTime()) > observationMaxAge {
				_ = os.Remove(path)
				continue
			}
			if dir != own || !strings.HasSuffix(file.Name(), ".json") {
				continue
			}
			raw, err := os.ReadFile(path)
			var o watchdogObservation
			if err != nil || json.Unmarshal(raw, &o) != nil || o.Version != 1 || o.SessionID != b.session.ID || !observationIDPattern.MatchString(o.ID) {
				_ = os.Remove(path)
				continue
			}
			b.obsPending[o.ID] = o
		}
		_ = os.Remove(dir) // Only succeeds once empty.
	}
	return len(b.obsPending) > 0
}

// binding is the account and binding generation the launch runs on now.
func (b *Broker) binding() accountBinding {
	b.accountMu.Lock()
	handler := b.accountHandler
	b.accountMu.Unlock()
	if handler == nil {
		return accountBinding{}
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	out, err := handler(ctx, accountBindingOp, nil)
	if current, ok := out.(accountBinding); err == nil && ok {
		return current
	}
	return accountBinding{}
}

// refusedShape is a schema refusal of the report itself (400, 422).
func refusedShape(err error) bool {
	var portalErr *PortalError
	return errors.As(err, &portalErr) && (portalErr.Status == http.StatusBadRequest || portalErr.Status == http.StatusUnprocessableEntity)
}

// permanentObservationError is a refusal a replay cannot change.
func permanentObservationError(err error) bool {
	var portalErr *PortalError
	if !errors.As(err, &portalErr) {
		return false
	}
	s := portalErr.Status
	return s >= 400 && s < 500 && s != 408 && s != 409 && s != 425 && s != 429
}

// watchdogActivity takes a failure report: it is persisted before anything
// is sent, then forwarded once. An unacknowledged one stays for the replay
// loop and for Finish; an acknowledged (or settled) id answers 200 again
// without a second report.
func (b *Broker) watchdogActivity(w http.ResponseWriter, raw []byte, header string) bool {
	o, ok := parseObservation(raw)
	if !ok {
		return false
	}
	if observationIDPattern.MatchString(header) {
		o.ID = header
	} else {
		o.ID = WatchdogObservationID("broker", newUUID())
	}
	current := b.binding()
	b.obsMu.Lock()
	if reason, done := b.obsSettled[o.ID]; done {
		b.obsMu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"acknowledged": reason.acknowledged, "observation_id": o.ID})
		return true
	}
	if stored, known := b.obsPending[o.ID]; known {
		o = stored
	} else {
		o.SessionID, o.Engine = b.session.ID, b.session.Engine
		o.AccountID, o.BindingGeneration = current.AccountID, current.Generation
		o.ObservedAt = time.Now().UTC().Format(time.RFC3339)
		b.obsPending[o.ID] = o
		b.trimObservationsLocked()
		b.persistObservation(o)
	}
	b.obsMu.Unlock()
	// Detached from the hook's request: a hook that gives up must not cancel
	// the report it handed over.
	output, err := b.deliverObservation(b.ctx, o, current)
	if err != nil {
		b.wakeObservations()
		var portalErr *PortalError
		if errors.As(err, &portalErr) {
			writeBrokerErrorExtra(w, portalErr.Status, portalErr.Code, portalErr.Message, portalErr.Extra)
			return true
		}
		writeBrokerError(w, http.StatusBadGateway, "broker_upstream_unavailable", "Portal relay is unavailable")
		return true
	}
	if len(output) == 0 {
		output = json.RawMessage(`{}`)
	}
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(output)
	return true
}

type settledObservation struct {
	acknowledged bool
	at           time.Time
}

var errObservationBusy = &PortalError{Status: http.StatusServiceUnavailable, Code: "watchdog_observation_in_flight", Message: "This failure report is being sent"}

// deliverObservation sends one pending observation unless another sender
// holds it. Against a server without failure_account_v1 a replay goes out
// only while the launch still runs on the binding the turn ran on: that
// server attributes the report to the session's current account, so after a
// switch it would mark the wrong one. A server with it attributes a stamped
// report to the account it names (or to none), so the replay is sent.
func (b *Broker) deliverObservation(parent context.Context, o watchdogObservation, current accountBinding) (json.RawMessage, error) {
	features := b.watchdogFeatures(parent)
	b.obsMu.Lock()
	if _, pending := b.obsPending[o.ID]; !pending {
		reason, done := b.obsSettled[o.ID]
		b.obsMu.Unlock()
		if done && reason.acknowledged {
			return nil, nil
		}
		return nil, &PortalError{Status: http.StatusGone, Code: "watchdog_observation_superseded", Message: "This failure report no longer applies"}
	}
	if b.obsInflight[o.ID] {
		b.obsMu.Unlock()
		return nil, errObservationBusy
	}
	// An observation without a binding (no account tools yet) has nothing
	// to compare and goes out as it would have before.
	known := o.AccountID != 0 || o.BindingGeneration != 0
	moved := known && (current.AccountID != o.AccountID || current.Generation != o.BindingGeneration)
	if moved && !(features.failureAccount && o.stamped()) {
		b.settleObservationLocked(o.ID, false)
		b.obsMu.Unlock()
		return nil, &PortalError{Status: http.StatusGone, Code: "watchdog_observation_superseded", Message: "The account binding moved since this failure"}
	}
	b.obsInflight[o.ID] = true
	b.obsMu.Unlock()
	ctx, cancel := context.WithTimeout(parent, observationTimeout)
	defer cancel()
	var output json.RawMessage
	path := "/host/agent-sessions/" + url.PathEscape(b.session.ID) + "/watchdog/activity"
	err := b.session.bridgeJSON(ctx, http.MethodPost, path, o.activityBody(features), &output)
	if (features.failureAccount || features.observation) && refusedShape(err) {
		// The server no longer takes what it advertised (rolled back under
		// this session): the legacy report, once, and never the new fields
		// again. A moved binding is not sent unstamped.
		b.session.refuseWatchdogFeatures()
		if moved {
			err = &PortalError{Status: http.StatusGone, Code: "watchdog_observation_superseded", Message: "The account binding moved since this failure"}
		} else {
			output = nil
			err = b.session.bridgeJSON(ctx, http.MethodPost, path, o.activityBody(watchdogFeatures{known: true}), &output)
		}
	}
	b.obsMu.Lock()
	delete(b.obsInflight, o.ID)
	if err == nil || permanentObservationError(err) {
		b.settleObservationLocked(o.ID, err == nil)
	}
	b.obsMu.Unlock()
	return output, err
}

func (b *Broker) settleObservationLocked(id string, acknowledged bool) {
	delete(b.obsPending, id)
	b.removeObservationFile(id)
	now := time.Now()
	for key, value := range b.obsSettled {
		if now.Sub(value.at) > observationSettled {
			delete(b.obsSettled, key)
		}
	}
	b.obsSettled[id] = settledObservation{acknowledged: acknowledged, at: now}
}

// trimObservationsLocked keeps the newest observationMaxCount records.
func (b *Broker) trimObservationsLocked() {
	if len(b.obsPending) <= observationMaxCount {
		return
	}
	for _, o := range b.pendingObservationsLocked()[:len(b.obsPending)-observationMaxCount] {
		b.settleObservationLocked(o.ID, false)
	}
}

// pendingObservationsLocked is the pending set, oldest first.
func (b *Broker) pendingObservationsLocked() []watchdogObservation {
	list := make([]watchdogObservation, 0, len(b.obsPending))
	for _, o := range b.obsPending {
		list = append(list, o)
	}
	sort.Slice(list, func(i, j int) bool {
		if list[i].ObservedAt != list[j].ObservedAt {
			return list[i].ObservedAt < list[j].ObservedAt
		}
		return list[i].ID < list[j].ID
	})
	return list
}

func (b *Broker) wakeObservations() {
	select {
	case b.obsWake <- struct{}{}:
	default:
	}
}

// replayObservations sends every pending observation once and returns how
// many are still unacknowledged.
func (b *Broker) replayObservations(ctx context.Context) int {
	b.obsMu.Lock()
	pending := b.pendingObservationsLocked()
	b.obsMu.Unlock()
	if len(pending) == 0 {
		return 0
	}
	current := b.binding()
	left := 0
	for _, o := range pending {
		if ctx.Err() != nil {
			return len(pending)
		}
		if observed, err := time.Parse(time.RFC3339, o.ObservedAt); err == nil && time.Since(observed) > observationMaxAge {
			b.obsMu.Lock()
			b.settleObservationLocked(o.ID, false)
			b.obsMu.Unlock()
			continue
		}
		if _, err := b.deliverObservation(ctx, o, current); err != nil && !permanentObservationError(err) {
			left++
		}
	}
	return left
}

// runObservationReplay owns the spool for the broker's lifetime: the hook
// process that reported a failure has long exited when the upstream answers
// again. A wake means something is pending; it is retried after a delay that
// doubles up to a minute until nothing is left.
func (b *Broker) runObservationReplay() {
	for {
		select {
		case <-b.ctx.Done():
			return
		case <-b.obsWake:
		}
		for delay := b.obsRetryBase; ; {
			timer := time.NewTimer(delay)
			select {
			case <-b.ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
			if b.replayObservations(b.ctx) == 0 {
				break
			}
			if delay *= 2; delay > time.Minute {
				delay = time.Minute
			}
		}
	}
}

// flushObservations replays what is pending within ctx and returns the
// newest observation still unacknowledged, for Finish to carry.
func (b *Broker) flushObservations(ctx context.Context) map[string]any {
	if b == nil {
		return nil
	}
	b.replayObservations(ctx)
	b.obsMu.Lock()
	defer b.obsMu.Unlock()
	pending := b.pendingObservationsLocked()
	if len(pending) == 0 {
		return nil
	}
	return pending[len(pending)-1].finishBody(b.session.features())
}

// discardObservations ends the spool once Finish carried what was left: no
// later process holds this session's bridge to replay it with.
func (b *Broker) discardObservations() {
	if b == nil {
		return
	}
	b.obsMu.Lock()
	for _, o := range b.pendingObservationsLocked() {
		b.settleObservationLocked(o.ID, false)
	}
	b.obsMu.Unlock()
	if dir := b.observationDir(); dir != "" {
		_ = os.Remove(dir)
	}
}
