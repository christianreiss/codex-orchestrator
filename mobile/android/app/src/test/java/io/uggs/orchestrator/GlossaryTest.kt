package io.uggs.orchestrator

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.File

/**
 * The glossary in docs/android-design.md ("Terms") holds for every user-visible string: one word per thing, and no
 * infrastructure words. Key names and XML comments are not checked, only the text of `<string>` and `<item>`.
 */
class GlossaryTest {
    private fun resDir(): File = listOf(File("src/main/res"), File("app/src/main/res")).first { it.isDirectory }

    private val german = listOf(
        "\\bAgents\\b", "Posteingang", "Unterhaltung", "Konferenz", "Login", "Operator", "Betreiber", "Flotte",
        "Cache", "Companion-Dienst", "entfernte Sitzung", "Telefon", "\\bJSON\\b",
    ).map { Regex(it) }

    private val english = listOf(
        "fleet", "caches?", "cached", "companion service", "conferences?", "logins?", "operators?", "conversations?",
        "remote sessions?", "phones?", "JSON",
    ).map { Regex("\\b$it\\b", RegexOption.IGNORE_CASE) }

    /** Console menu labels the pairing help quotes verbatim; they are the console's words, not the app's. */
    private val quotedConsoleLabels = mapOf("pair_where_body" to listOf("Companion devices", "Pair companion device"))

    private val comment = Regex("<!--.*?-->", RegexOption.DOT_MATCHES_ALL)
    private val string = Regex("<string\\s+name=\"([^\"]+)\"[^>]*>(.*?)</string>", RegexOption.DOT_MATCHES_ALL)
    private val group = Regex("<(plurals|string-array)\\s+name=\"([^\"]+)\"[^>]*>(.*?)</\\1>", RegexOption.DOT_MATCHES_ALL)
    private val item = Regex("<item[^>]*>(.*?)</item>", RegexOption.DOT_MATCHES_ALL)

    /** (key, text) for every string and plural/array item of one file. */
    private fun texts(file: File): List<Pair<String, String>> {
        val xml = comment.replace(file.readText(), "")
        val singles = string.findAll(xml).map { it.groupValues[1] to it.groupValues[2] }
        val items = group.findAll(xml).flatMap { g -> item.findAll(g.groupValues[3]).map { g.groupValues[2] to it.groupValues[1] } }
        return (singles + items).toList()
    }

    @Test fun noBannedTermInAnyUserVisibleString() {
        val files = resDir().listFiles { f -> f.isDirectory && f.name.startsWith("values") }.orEmpty()
            .flatMap { dir -> dir.listFiles { f -> f.name.startsWith("strings_") && f.name.endsWith(".xml") }.orEmpty().toList() }
        assertTrue("no strings_*.xml found under ${resDir()}", files.isNotEmpty())
        val problems = files.sortedBy { it.path }.flatMap { file ->
            val folder = file.parentFile.name
            val banned = if (folder == "values-de" || folder.startsWith("values-de-")) german else english
            texts(file).flatMap { (key, raw) ->
                val text = quotedConsoleLabels[key].orEmpty().fold(raw) { acc, label -> acc.replace(label, "") }
                banned.filter { it.containsMatchIn(text) }.map { "$folder/${file.name}: $key uses \"${it.find(text)!!.value}\": $raw" }
            }
        }
        if (problems.isNotEmpty()) fail("Banned terms (see docs/android-design.md › Terms):\n" + problems.joinToString("\n"))
    }

    private fun plural(dir: String, file: String, key: String): List<String> =
        item.findAll(Regex("<plurals\\s+name=\"$key\"[^>]*>(.*?)</plurals>", RegexOption.DOT_MATCHES_ALL).find(File(resDir(), "$dir/$file").readText())!!.groupValues[1])
            .map { it.groupValues[1] }.toList()

    private fun value(dir: String, file: String, key: String): String =
        Regex("<string\\s+name=\"$key\"[^>]*>(.*?)</string>").find(File(resDir(), "$dir/$file").readText())!!.groupValues[1]

    /** What waits on the reader is "Needs you": no Chats or access string calls it "pending" (a sign-in check may still be). */
    @Test fun theQueueIsNeedsYouNotPending() {
        val texts = listOf("strings_inbox.xml", "strings_approvals.xml", "strings_push.xml").flatMap { texts(File(resDir(), "values/$it")) }
        val pending = texts.filter { Regex("\\bpending\\b", RegexOption.IGNORE_CASE).containsMatchIn(it.second) }
        assertTrue("the queue is Needs you, not pending: $pending", pending.isEmpty())
    }

    /** One spelling per quota window and one access verb, as `docs/contracts/status-terms.json` (shared with the console). */
    @Test fun quotaWindowsAndTheAccessVerbFollowTheContract() {
        assertEquals("%1\$d-hour", value("values", "strings_quotas.xml", "quotas_window_hours"))
        assertEquals("Weekly", value("values", "strings_quotas.xml", "quotas_window_weekly"))
        assertEquals("Monthly", value("values", "strings_quotas.xml", "quotas_window_monthly"))
        assertEquals("%1\$d-Stunden", value("values-de", "strings_quotas.xml", "quotas_window_hours"))
        assertEquals("Wöchentlich", value("values-de", "strings_quotas.xml", "quotas_window_weekly"))
        assertEquals("Monatlich", value("values-de", "strings_quotas.xml", "quotas_window_monthly"))
        assertEquals("Allow for %s", value("values", "strings_approvals.xml", "approval_allow"))
        // Status-terms `account_now` (2026-12-15): "In use · N sessions", never "Active"; "At limit · back {time}".
        assertEquals(listOf("In use · %d session", "In use · %d sessions"), plural("values", "strings_quotas.xml", "quotas_usage_in_use"))
        assertEquals(listOf("In Benutzung · %d Sitzung", "In Benutzung · %d Sitzungen"), plural("values-de", "strings_quotas.xml", "quotas_usage_in_use"))
        assertEquals("In use", value("values", "strings_quotas.xml", "quotas_usage_active"))
        assertEquals("At limit · back %1\$s", value("values", "strings_quotas.xml", "quotas_usage_cooldown_back"))
        assertEquals("Am Limit · wieder ab %1\$s", value("values-de", "strings_quotas.xml", "quotas_usage_cooldown_back"))
        assertEquals("Zulassen für %s", value("values-de", "strings_approvals.xml", "approval_allow"))
        assertEquals("Deny access", value("values", "strings_approvals.xml", "approval_deny"))
        assertEquals("Zugriff ablehnen", value("values-de", "strings_approvals.xml", "approval_deny"))
        assertEquals("Deny access", value("values", "strings_push.xml", "push_action_deny"))
        assertEquals("Zugriff ablehnen", value("values-de", "strings_push.xml", "push_action_deny"))
    }
}
