package agentbus

import (
	"context"
	"os"
	"strings"
)

// grokHook reports whether this hook runs under a cgx launch.
func grokHook() bool {
	return strings.TrimSpace(os.Getenv("CXX_AGENT_PORTAL_ENGINE")) == "grok"
}

// grokCreditPhrases are the provider's wording of a subscription or credit
// budget that is used up. Grok classifies every 429 and every 503/529
// capacity error as `rate_limit`, so the class alone says nothing about the
// account. The phrase set comes from upstream fixtures ("You ran out of
// credits. [WKE=personal-team-blocked:spending-limit]"); the SuperGrok
// subscription wording is not captured yet (docs/interface-cgx.md, P10).
var grokCreditPhrases = []string{"ran out of credits", "out of credits", "spending-limit", "spending limit", "usage limit"}

// grokTeamPolicyRefusal recognises, in lowercased provider wording, a run that
// the account's team administrator forbids: "Your team administrator has
// disabled headless mode" and "... disabled always-approve" (Grok 1.0.108+,
// "Disable CLI headless mode" and "Run Everything" team settings).
func grokTeamPolicyRefusal(text string) bool {
	return strings.Contains(text, "your team administrator has disabled")
}

// grokCreditExhausted tells a used-up Grok budget of the bound account from
// throttling and capacity: only a root-session StopFailure of class
// `rate_limit` whose wording names the budget counts.
func grokCreditExhausted(v map[string]any) bool {
	if watchdogHookFailure(v) != "capacity" || stringArg(v, "error") != "rate_limit" {
		return false
	}
	event := stringArg(v, "hook_event_name")
	if event == "" {
		event = stringArg(v, "hookEventName")
	}
	if event != "StopFailure" {
		return false
	}
	text := strings.ToLower(stopFailureText(v))
	if strings.Contains(text, "at capacity") || strings.Contains(text, "overloaded") {
		return false
	}
	for _, phrase := range grokCreditPhrases {
		if strings.Contains(text, phrase) {
			return true
		}
	}
	return false
}

// GrokLeaderIdle reports whether every resident session and subagent of the
// private leader at socket is idle: the turn boundary of a live account
// switch. A separate passive connection, like the activity reader; it sends
// no prompt and answers no request. A state it does not know is not idle.
func GrokLeaderIdle(ctx context.Context, socket string) (bool, error) {
	q, err := openGrokQueue(ctx, socket, "")
	if err != nil {
		return false, err
	}
	defer q.close()
	q.mu.Lock()
	list, err := q.roster()
	q.mu.Unlock()
	if err != nil {
		return false, err
	}
	return grokRosterIdle(list), nil
}

func grokRosterIdle(list grokRoster) bool {
	for _, s := range list.Sessions {
		if !s.Resident {
			continue
		}
		switch s.Activity {
		case "idle", "dead", "completed":
		default:
			return false
		}
	}
	return true
}
