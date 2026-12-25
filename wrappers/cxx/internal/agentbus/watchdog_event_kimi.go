package agentbus

import "os"

// Kimi Code's StopFailure hook (kimi-hooks-v1) names the failed turn's error
// class in `error_type` (the serialized error name, camelCase `errorType`
// converted to snake_case by the hook matcher) and its text in
// `error_message`. kimi-code 2.5.3 through 2.9.0 classify an HTTP 429 whose
// error code is `exceeded_current_quota_error` as APIProviderQuotaExhaustedError
// (core llm/builtin/provider/kimi/errors.ts; the classes live in agent-core-v2
// llm-adapter/contract/errors.ts up to 2.8.1 and provider-catalog/errors.ts
// from 2.9.0, names unchanged); every other 429 is APIProviderRateLimitError,
// and an overloaded provider APIProviderOverloadedError.
const (
	kimiQuotaExhaustedError = "APIProviderQuotaExhaustedError"
	kimiRateLimitError      = "APIProviderRateLimitError"
	kimiOverloadedError     = "APIProviderOverloadedError"
)

// kimiStopFailure returns the error class of a Kimi StopFailure hook and
// true; false for anything else (another engine, another event, no class).
func kimiStopFailure(v map[string]any) (string, bool) {
	if os.Getenv("CXX_AGENT_PORTAL_ENGINE") != "kimi" {
		return "", false
	}
	if stringArg(v, "subagent_type") != "" || stringArg(v, "subagentType") != "" || subagentHook(stringArg(v, "agent_id")) {
		// A subagent's failure is not the root turn's: claimed, unreported.
		return "", true
	}
	event := stringArg(v, "hook_event_name")
	if event == "" {
		event = stringArg(v, "hookEventName")
	}
	if event != "StopFailure" {
		return "", false
	}
	kind := stringArg(v, "error_type")
	if kind == "" {
		kind = stringArg(v, "errorType")
	}
	// Without a class the shared classifier reads the payload, as before.
	return kind, kind != ""
}

// kimiHookFailure classifies a Kimi StopFailure. Only capacity reaches the
// watchdog: the account's quota ran out, or the provider is rate limiting or
// overloaded. Other Kimi turn failures are not reported, as before this hook
// was rendered.
func kimiHookFailure(v map[string]any) (string, bool) {
	kind, ok := kimiStopFailure(v)
	if !ok || kind == "" {
		return "", ok
	}
	switch kind {
	case kimiQuotaExhaustedError, kimiRateLimitError, kimiOverloadedError:
		return "capacity", true
	}
	return "", true
}

// kimiHookQuotaLimit reports a Kimi StopFailure that exhausted the bound
// account's quota: the server marks the account exhausted and moves the
// session to another account of the pool. A rate limit or an overloaded
// provider says nothing about the account.
func kimiHookQuotaLimit(v map[string]any) (bool, bool) {
	kind, ok := kimiStopFailure(v)
	if !ok {
		return false, false
	}
	return kind == kimiQuotaExhaustedError, true
}
