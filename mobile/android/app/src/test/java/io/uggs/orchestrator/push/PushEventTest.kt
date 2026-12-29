package io.uggs.orchestrator.push

import io.uggs.orchestrator.domain.PromptOption
import io.uggs.orchestrator.domain.PushTarget
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The S4 payloads (docs/interface-api.md › Pushes) as the server's push-owner.ts builds them. */
class PushEventTest {
    private val device = "device-1"
    private val session = "11111111-1111-4111-8111-111111111111"
    private fun data(kind: String, vararg extra: Pair<String, String>) =
        mapOf("notification_id" to "n-$kind", "device_id" to device, "kind" to kind, "target_id" to session) + extra

    @Test fun approvalCarriesTheSheetContextAndItsDeadline() {
        val event = PushEvent.parse(data("approval", "target_id" to "42", "fqdn" to "jadon.example", "request_ip" to "192.0.2.42",
            "engine" to "Claude", "requested_at" to "2026-11-30T10:00:00Z", "expires_at" to "2026-11-30T10:05:00Z"), device) as PushEvent.Approval
        assertEquals(42L, event.requestId)
        assertEquals("jadon.example", event.fqdn)
        assertEquals("192.0.2.42", event.requestIp)
        assertEquals("claude", event.engine)
        assertEquals(java.time.Instant.parse("2026-11-30T10:05:00Z").toEpochMilli(), event.expiresAt)
        // An empty request_ip (allowed by the server) is absent, not "".
        assertNull((PushEvent.parse(data("approval", "target_id" to "42", "request_ip" to ""), device) as PushEvent.Approval).requestIp)
        assertTrue(PushEvent.parse(data("approval", "target_id" to "x"), device) is PushEvent.Unknown)
    }

    @Test fun aCallNamesWhoCallsAndWhy() {
        val event = PushEvent.parse(data("call", "call_id" to "c1", "agent_name" to "Karlotta", "engine" to "Claude", "reason" to "Database is down",
            "expires_at" to "2026-12-29T18:00:45Z"), device) as PushEvent.Call
        assertEquals("c1", event.call.id)
        assertEquals("Karlotta", event.call.agentName)
        assertEquals("claude", event.call.engine)
        assertEquals("Database is down", event.call.reason)
        assertEquals(session, event.call.conversation)
        assertEquals(java.time.Instant.parse("2026-12-29T18:00:45Z").toEpochMilli(), event.call.expiresAt)
        assertTrue(PushEvent.parse(data("call", "agent_name" to "Karlotta"), device) is PushEvent.Unknown)
        val over = PushEvent.parse(data("call_ended", "call_id" to "c1", "reason" to "answered_elsewhere"), device) as PushEvent.CallEnded
        assertEquals("c1" to "answered_elsewhere", over.callId to over.reason)
    }

    @Test fun questionChoicesUseTheOptionIdsAndNeverMoreThanThree() {
        val options = """[{"id":"yes-value","label":"Yes"},{"id":"no-value","label":"No"}]"""
        val event = PushEvent.parse(data("question", "conversation_key" to "agent:$session", "agent_name" to "Liliana", "prompt_id" to "p1",
            "prompt_version" to "3", "answer_mode" to "both", "options" to options, "choices" to """["Yes","No"]""", "summary" to "Ship it?"), device) as PushEvent.Question
        assertEquals(listOf(PromptOption("yes-value", "Yes"), PromptOption("no-value", "No")), event.choices)
        assertEquals("p1", event.promptId)
        assertEquals(3, event.promptVersion)
        assertTrue(event.allowsText)
        assertEquals(PushTarget.Direct(session), event.push.target)
        // Four options: no buttons (the fourth could not be chosen); text-only: none; choice-only: no typed answer.
        val four = """[{"id":"a","label":"A"},{"id":"b","label":"B"},{"id":"c","label":"C"},{"id":"d","label":"D"}]"""
        assertEquals(emptyList<PromptOption>(), (PushEvent.parse(data("question", "prompt_id" to "p1", "options" to four, "answer_mode" to "choice"), device) as PushEvent.Question).choices)
        assertEquals(emptyList<PromptOption>(), (PushEvent.parse(data("question", "prompt_id" to "p1", "options" to options, "choices" to """["Yes","No"]""", "answer_mode" to "text"), device) as PushEvent.Question).choices)
        assertEquals(false, (PushEvent.parse(data("question", "prompt_id" to "p1", "answer_mode" to "choice"), device) as PushEvent.Question).allowsText)
        // A question without a prompt is not a question.
        assertTrue(PushEvent.parse(data("question"), device) is PushEvent.Unknown)
    }

    @Test fun choiceLabelsMustMatchOptions() {
        val options = listOf(PromptOption("a", "Alpha"), PromptOption("b", "Beta"))
        assertEquals(options, questionChoices("""["Alpha","Beta"]""", options))
        assertEquals(emptyList<PromptOption>(), questionChoices("""["Alpha","Gamma"]""", options))
        assertEquals(listOf(PromptOption("Go", "Go")), questionChoices("""["Go"]""", emptyList()))
        assertEquals(emptyList<PromptOption>(), questionChoices("""not json""", options))
        assertEquals(options, questionChoices(null, options))
    }

    @Test fun resolvedNamesItsItemAndRef() {
        val event = PushEvent.parse(data("resolved", "ref" to "approval", "target_id" to "7", "item_id" to "42", "resolution" to "denied", "resolved_at" to "2026-11-30T10:01:00Z"), device) as PushEvent.Resolved
        assertEquals(ResolvedRef.Approval, event.ref)
        assertEquals("42", event.itemId)
        assertEquals("approval:42", ItemKeys.of(event.ref, event.itemId))
        assertEquals("prompt:p1", ItemKeys.of((PushEvent.parse(data("resolved", "ref" to "prompt", "item_id" to "p1"), device) as PushEvent.Resolved).ref, "p1"))
        assertTrue(PushEvent.parse(data("resolved", "ref" to "host", "item_id" to "1"), device) is PushEvent.Unknown)
        assertTrue(PushEvent.parse(data("resolved", "ref" to "prompt"), device) is PushEvent.Unknown)
    }

    @Test fun unknownKindsOtherDevicesAndMalformedPushesPostNothing() {
        assertTrue(PushEvent.parse(data("agent_update"), device) is PushEvent.Unknown)
        assertTrue(PushEvent.parse(data("reply", "event_cursor" to "9"), "another-device") is PushEvent.Unknown)
        assertTrue(PushEvent.parse(data("reply") - "notification_id", device) is PushEvent.Unknown)
        assertTrue(PushEvent.parse(data("reply"), null) is PushEvent.Unknown)
        assertTrue(PushEvent.parse(data("read", "event_cursor" to "0"), device) is PushEvent.Unknown)
        assertTrue(PushEvent.parse(emptyMap(), device) is PushEvent.Unknown)
    }

    @Test fun conversationReadAndQuotaPushes() {
        assertTrue(PushEvent.parse(data("reply", "event_cursor" to "9"), device) is PushEvent.Reply)
        assertEquals("notice-1", (PushEvent.parse(data("attention", "notice_id" to "notice-1", "severity" to "blocker"), device) as PushEvent.Attention).noticeId)
        val room = "44444444-4444-4444-8444-444444444444"
        assertEquals(room, (PushEvent.parse(data("room", "room_id" to room, "conversation_key" to "room:$room"), device) as PushEvent.Room).roomId)
        assertEquals(PushEvent.Read("n-read", session, 12), PushEvent.parse(data("read", "event_cursor" to "12"), device))
        assertEquals(room, (PushEvent.parse(data("room_read", "room_id" to room, "read_at" to ""), device) as PushEvent.RoomRead).roomId)
        val quota = PushEvent.parse(data("quota", "engine" to "codex", "account_id" to "5", "window" to "weekly", "used_percent" to "87.4",
            "threshold" to "80", "resets_at" to "2026-12-01T00:00:00Z"), device) as PushEvent.Quota
        assertEquals("long", quota.slot)
        assertEquals(80.0, quota.threshold!!, 0.0)
        val four = """[{"id":"a","label":"A"},{"id":"b","label":"B"},{"id":"c","label":"C"},{"id":"d","label":"D"}]"""
        val wide = PushEvent.parse(data("question", "conversation_key" to "agent:$session", "prompt_id" to "p", "options" to four), device) as PushEvent.Question
        assertTrue("four choices: none shown, but the overflow is known", wide.choices.isEmpty() && wide.choicesOverflow)
        val two = PushEvent.parse(data("question", "conversation_key" to "agent:$session", "prompt_id" to "p", "choices" to """["A","B"]"""), device) as PushEvent.Question
        assertFalse(two.choicesOverflow)
        assertEquals("short", (PushEvent.parse(data("quota", "engine" to "codex", "account_id" to "5", "window" to "short"), device) as PushEvent.Quota).slot)
    }

    @Test fun quotaResetCarriesTheEngineAccountAndDetectionTime() {
        val event = PushEvent.parse(data("quota_reset", "target_id" to "2", "account_id" to "2", "engine" to "codex", "account_label" to "Work",
            "detected_at" to "2026-12-01T22:30:00.000Z", "summary" to "Work (Codex): the weekly limit is back at 0 % (was 62 %)."), device) as PushEvent.QuotaReset
        assertEquals("codex", event.engine)
        assertEquals("2", event.accountId)
        assertEquals(java.time.Instant.parse("2026-12-01T22:30:00Z").toEpochMilli(), event.detectedAt)
        assertTrue(event.summary!!.startsWith("Work (Codex)"))
        assertTrue(PushEvent.parse(data("quota_reset", "account_id" to "2", "engine" to "other"), device) is PushEvent.Unknown)
    }

    @Test fun anAccountLoginPushNamesTheAccountToSignInTo() {
        val event = PushEvent.parse(data("account_login", "target_id" to "10", "account_id" to "10", "engine" to "claude", "account_label" to "Bay",
            "summary" to "Bay (Claude): the sign-in no longer works."), device) as PushEvent.AccountLogin
        assertEquals(listOf("claude", "10", "Bay"), listOf(event.engine, event.accountId, event.accountLabel))
        assertTrue(PushEvent.parse(data("account_login", "target_id" to "", "engine" to "claude"), device) is PushEvent.Unknown)
        assertTrue(PushEvent.parse(data("account_login", "account_id" to "10", "engine" to "other"), device) is PushEvent.Unknown)
    }

    @Test fun bankedResetCarriesTheOccasionAndItsEnd() {
        val event = PushEvent.parse(data("banked_reset", "target_id" to "4", "account_id" to "4", "account_label" to "Bay", "occasion" to "expiry48",
            "ends_at" to "2026-12-10T08:00:00.000Z", "summary" to "Bay: a weekly reset expires in 40 h."), device) as PushEvent.BankedReset
        assertEquals("4", event.accountId)
        assertEquals("expiry48", event.occasion)
        assertEquals(java.time.Instant.parse("2026-12-10T08:00:00Z").toEpochMilli(), event.endsAt)
        assertEquals("Bay: a weekly reset expires in 40 h.", event.summary)
        // An occasion this app does not know is not shown.
        assertTrue(PushEvent.parse(data("banked_reset", "account_id" to "4", "occasion" to "later"), device) is PushEvent.Unknown)
    }

    @Test fun anAnswerOfIrisChatNamesTheConversationAndNothingItSays() {
        val data = mapOf("kind" to "chat", "device_id" to "d1", "notification_id" to "n1", "conversation_id" to "c1", "title" to "Einkauf", "event" to "research")
        assertEquals(PushEvent.Chat("n1", "c1", "Einkauf", "research"), PushEvent.parse(data, "d1"))
        assertEquals(PushEvent.Unknown("chat"), PushEvent.parse(data - "conversation_id", "d1"))
        assertEquals(PushEvent.Unknown("chat"), PushEvent.parse(data, "another"))
    }
}
