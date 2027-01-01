package io.uggs.orchestrator

import android.Manifest
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.isDisplayed
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToNode
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTextReplacement
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.CompanionTestServer.Companion.ok
import io.uggs.orchestrator.harness.Fixtures
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForStillLayout
import io.uggs.orchestrator.harness.waitForTag
import okhttp3.mockwebserver.MockResponse
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.TimeZone

/** Projects, tasks and settings of Iris Chat, reached through its list, against a server that remembers what it is told. */
@RunWith(AndroidJUnit4::class)
class ChatPlacesUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext

    // ---- The server ----

    @Volatile private var voice = """{"state":"missing","bytes":1100000000,"done":0,"error":null,"voices":["F1","F2","M1"]}"""
    @Volatile private var projects = listOf<Pair<String, String>>()
    @Volatile private var instructions = "Answer in German." to "v1"
    @Volatile private var files = listOf("plan.md")
    @Volatile private var tasks = listOf<JSONObject>()
    @Volatile private var memories = listOf("Sails a Folkboat", "Lives in Kiel")
    @Volatile private var settings = JSONObject("""{"instructions":"","memory_enabled":true,"recaps_enabled":true,"selection":null,"time_zone":null}""")
    @Volatile private var recaps = listOf("Grew red roses.", "Plans a week in Lisbon.")
    private val fleet = """{"slug":"boat","title":"Boat works","state":"connected"}"""

    private fun status() = """{"enabled":true,"available":true,"reason":null,"engines":[{"engine":"claude","available":true,"web_search":true,"models":[
        {"id":"opus","label":"Claude Opus","efforts":["low","high"],"default_effort":"high"},{"id":"haiku","label":"Claude Haiku","efforts":[],"default_effort":null}]}],
        "default":{"engine":"claude","model":"opus","effort":"high"},"limits":{"text_chars":200000,"files":10,"file_bytes":31457280,"accept":["*/*"]},"voice":$voice,"fleet_admin":false}"""
    private fun head(project: Pair<String, String>) = """"id":"${project.first}","name":"${project.second}","conversations":1,"files":${files.size},"updated_at":"2026-12-28T10:00:00Z","fleet":$fleet,"writable":true"""
    private fun view(project: Pair<String, String>) = """{${head(project)},"instructions":${JSONObject.quote(instructions.first)},"instructions_version":"${instructions.second}"}"""
    private fun remembered() = """{"memories":${JSONArray(memories.mapIndexed { index, text -> JSONObject().put("id", "m$index").put("text", text) })}}"""
    private fun conversation(id: String, title: String) = """{"id":"$id","title":"$title","created_at":"2026-12-28T10:00:00Z","updated_at":"2026-12-28T10:00:00Z","project_id":null}"""
    private fun body(request: okhttp3.mockwebserver.RecordedRequest, path: String): JSONObject = JSONObject(server.requests(request.method!!, path).last().body)

    @Before fun setUp() {
        if (android.os.Build.VERSION.SDK_INT >= 33) InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        server.me = Fixtures.read("shell/me-operator.json").replace("\"feedback.manage\"", "\"feedback.manage\", \"chat.use\"").replaceFirst("{", "{\"chat_protocol\":1,\"chat\":true,")
        server.on("GET", "/chat/status") { status() }
        server.on("GET", "/chat/conversations") { """{"conversations":[${conversation("c1", "Winter storage")}],"next_cursor":null}""" }
        for ((id, title) in listOf("c1" to "Winter storage", "c9" to "News")) server.on("GET", "/chat/conversations/$id") { """{"conversation":${conversation(id, title)},"messages":[],"run":null,"documents":[]}""" }
        server.on("GET", "/chat/projects") { """{"projects":[${projects.joinToString { "{${head(it)}}" }}],"can_connect":true}""" }
        server.on("POST", "/chat/projects") { request -> ("p1" to body(request, "/chat/projects").getString("name")).also { projects = listOf(it) }.let(::view) }
        server.respond("GET", "/chat/projects/p1") {
            val project = projects.firstOrNull()
            // The page may read it once more after it was deleted.
            if (project == null) CompanionTestServer.error(404, "not_found") else ok("""{"project":${view(project)},"files":[${files.joinToString { """{"id":"$it","name":"$it","media_type":"text/plain","size_bytes":2048,"kind":"text","updated_at":"2026-12-28T10:00:00Z","host":"web01.example.org"}""" }}],"memories":[{"id":"m7","text":"The mast is 11 m"}]}""")
        }
        server.respond("PATCH", "/chat/projects/p1") { request ->
            val change = body(request, "/chat/projects/p1")
            when {
                change.has("name") -> { projects = listOf("p1" to change.getString("name")); ok(view(projects.single())) }
                change.getString("instructions_version") != instructions.second -> MockResponse().setResponseCode(409).setHeader("Content-Type", "application/json")
                    .setBody("""{"status":"error","code":"chat_project_changed","message":"The instructions have changed meanwhile","instructions":${JSONObject.quote(instructions.first)},"instructions_version":"${instructions.second}"}""")
                else -> { instructions = change.getString("instructions") to instructions.second + "+"; ok(view(projects.single())) }
            }
        }
        server.on("DELETE", "/chat/projects/p1/files/plan.md") { files = emptyList(); """{"deleted":true}""" }
        server.on("DELETE", "/chat/projects/p1") { projects = emptyList(); """{"deleted":true}""" }
        server.on("GET", "/chat/tasks") { """{"tasks":${JSONArray(tasks)}}""" }
        server.on("POST", "/chat/tasks") { request -> stored(body(request, "/chat/tasks")).also { tasks = tasks + it }.toString() }
        server.on("PUT", "/chat/tasks/t1") { request -> stored(body(request, "/chat/tasks/t1")).also { tasks = listOf(it) }.toString() }
        server.on("DELETE", "/chat/tasks/t1") { tasks = emptyList(); """{"deleted":true}""" }
        server.on("POST", "/chat/tasks/t1/run") { """{"conversation_id":"c9"}""" }
        server.on("POST", "/chat/tasks/preview") { """{"next":["2030-01-07T06:00:00.000Z","2030-01-14T06:00:00.000Z"]}""" }
        server.on("GET", "/chat/settings") { settings.toString() }
        server.on("PUT", "/chat/settings") { request -> settings = body(request, "/chat/settings"); settings.toString() }
        server.on("GET", "/chat/memories") { remembered() }
        server.on("GET", "/chat/recaps") { """{"recaps":${JSONArray(recaps.map { JSONObject().put("conversation_id", "r${it.length}").put("title", "Garden").put("gist", it).put("points", JSONArray(listOf("In the front yard"))).put("updated_at", "2026-12-31T10:00:00Z") })},"next_cursor":null}""" }
        server.on("DELETE", "/chat/recaps/r15") { recaps = recaps.drop(1); """{"deleted":true}""" }
        server.on("POST", "/chat/memories") { request -> memories = memories + body(request, "/chat/memories").getString("text"); remembered() }
        server.on("DELETE", "/chat/memories/m0") { memories = memories.drop(1); remembered() }
        server.on("POST", "/chat/voice/prepare") { voice = """{"state":"downloading","bytes":1100000000,"done":0,"error":null,"voices":["F1","F2","M1"]}"""; voice }
    }
    private fun stored(input: JSONObject) = JSONObject(input.toString()).put("id", "t1").put("next_at", if (input.getBoolean("enabled")) "2030-01-07T06:00:00.000Z" else JSONObject.NULL)

    @After fun close() { scenario?.close() }

    // ---- The way there ----

    private fun wait(what: String, check: () -> Boolean) = try { compose.waitUntil(15_000) { check() } } catch (e: androidx.compose.ui.test.ComposeTimeoutException) { throw AssertionError("Not in time: $what", e) }

    /** Taps an entry of the chat's list, which slides in on a phone and stands beside the page in a wide window. */
    private fun fromList(tag: String) {
        if (compose.exists("chat-open-list")) { compose.onNodeWithTag("chat-open-list").performClick(); compose.waitForStillLayout() }
        compose.waitForTag(tag)
        wait("$tag is on the screen") { compose.onAllNodesWithTag(tag).onFirst().isDisplayed() }
        compose.onAllNodesWithTag(tag).onFirst().performClick()
    }
    private fun open(tag: String, screen: String) {
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        compose.waitForTag("nav-chat", 20_000)
        compose.onNodeWithTag("nav-chat").performClick()
        compose.waitForTag("screen-chat")
        fromList(tag)
        if (screen.isNotEmpty()) compose.waitForTag(screen)
    }
    private fun say(id: Int, vararg values: Any) = context.getString(id, *values)
    private fun confirm() { compose.waitForTag("confirm-dialog-confirm"); compose.onNodeWithTag("confirm-dialog-confirm").performClick() }

    // ---- A project ----

    @Test fun aProjectIsMadeAndItsInstructionsAreNeverOverwrittenUnseen() {
        open("chat-project-new", "project-name")
        compose.onNodeWithTag("project-name").performTextInput("Boat")
        compose.screenshot("chat-project-new")
        confirm()
        compose.waitForTag("project-page")
        assertEquals("Boat", JSONObject(server.requests("POST", "/chat/projects").single().body).getString("name"))
        compose.onNodeWithTag("project-shared").assertTextEquals(say(R.string.ichat_p_shared, "Boat works"))
        compose.waitForTag("project-chat")
        compose.screenshot("chat-project")

        compose.onNodeWithTag("project-page").performScrollToNode(hasTestTag("project-instructions-edit"))
        compose.onNodeWithTag("project-instructions-edit").performClick()
        compose.waitForTag("instructions-sheet-field")
        compose.onNodeWithTag("instructions-sheet-save").assertIsNotEnabled()
        // An agent writes them while the sheet is open.
        instructions = "Answer in English." to "v2"
        compose.onNodeWithTag("instructions-sheet-field").performTextReplacement("Answer in Danish.")
        compose.onNodeWithTag("instructions-sheet-save").performClick()
        compose.waitForTag("writing-changed")
        compose.onNodeWithTag("writing-theirs").assertTextEquals("Answer in English.")
        compose.onNodeWithTag("instructions-sheet-field").assertTextContains("Answer in Danish.")
        compose.onNodeWithTag("instructions-sheet-save").assertIsNotEnabled()
        compose.screenshot("chat-project-changed")
        assertEquals("nothing was overwritten", "Answer in English.", instructions.first)
        compose.onNodeWithTag("writing-insist").performScrollTo().performClick()
        wait("the own text is saved") { instructions.first == "Answer in Danish." }
        wait("the sheet is gone") { !compose.exists("instructions-sheet") }
        compose.onNodeWithTag("project-instructions").assertTextEquals("Answer in Danish.")
    }

    @Test fun aProjectIsRenamedEmptiedAndDeletedWithAQuestionEach() {
        projects = listOf("p1" to "Boat")
        open("chat-project", "project-page")
        compose.onNodeWithTag("project-page").performScrollToNode(hasTestTag("project-file"))
        compose.onNodeWithTag("project-file-remove").performClick()
        compose.waitForTag("confirm-dialog-confirm")
        assertTrue("nothing goes without an answer", server.requests("DELETE", "/chat/projects/p1/files/plan.md").isEmpty())
        confirm()
        wait("the file is gone") { !compose.exists("project-file") }

        compose.onNodeWithTag("project-menu").performClick()
        compose.waitForTag("project-rename")
        compose.screenshot("chat-project-menu")
        compose.onNodeWithTag("project-rename").performClick()
        compose.waitForTag("chat-rename")
        compose.onNodeWithTag("chat-rename").performTextReplacement("Sailing boat")
        confirm()
        wait("the new name stands in the bar") { compose.onAllNodes(hasText("Sailing boat")).fetchSemanticsNodes().isNotEmpty() }

        compose.onNodeWithTag("project-menu").performClick()
        compose.waitForTag("project-delete")
        compose.onNodeWithTag("project-delete").performClick()
        compose.waitForTag("confirm-dialog-confirm")
        compose.screenshot("chat-project-delete")
        confirm()
        compose.waitForTag("screen-chat")
        assertEquals(1, server.requests("DELETE", "/chat/projects/p1").size)
    }

    // ---- Tasks ----

    @Test fun aTaskIsWrittenSwitchedAndRun() {
        open("chat-tasks", "tasks-empty")
        compose.screenshot("chat-tasks-empty")
        compose.onNodeWithText(say(R.string.ichat_p_task_new)).performClick()
        compose.waitForTag("task-name")
        compose.onNodeWithTag("task-save").assertIsNotEnabled()
        compose.onNodeWithTag("task-name").performTextInput("News")
        compose.onNodeWithTag("task-prompt").performTextInput("What is new about Folkboats?")
        compose.onNodeWithTag("task-repeat").performScrollTo().performClick()
        compose.waitForTag("repeat:Weekly")
        compose.onNodeWithTag("repeat:Weekly").performClick()
        compose.waitForTag("task-weekday")
        compose.onNodeWithTag("task-time").performScrollTo().performClick()
        compose.waitForTag("time-picker")
        compose.screenshot("chat-task-time")
        confirm()
        wait("the server said when that is") { compose.exists("task-next") }
        compose.onNodeWithTag("task-same").performScrollTo().performClick()
        compose.screenshot("chat-task-form")
        compose.onNodeWithTag("task-save").assertIsEnabled().performClick()
        compose.waitForTag("task-row")
        val sent = JSONObject(server.requests("POST", "/chat/tasks").single().body)
        assertEquals("News", sent.getString("name"))
        assertTrue(sent.getBoolean("same_chat"))
        assertEquals("0 7 * * 1", sent.getJSONObject("timing").getString("cron"))
        assertEquals(TimeZone.getDefault().id, sent.getJSONObject("timing").getString("time_zone"))
        compose.screenshot("chat-tasks")

        compose.onNodeWithTag("task-switch").assertIsOn().performClick()
        wait("the server switched it off") { tasks.single().getBoolean("enabled").not() }
        wait("the switch says so") { runCatching { compose.onNodeWithTag("task-switch").assertIsOff() }.isSuccess }
        compose.onNodeWithTag("task-row").performClick()
        compose.waitForTag("task-run")
        compose.screenshot("chat-task-sheet")
        compose.onNodeWithTag("task-run").performClick()
        compose.waitForTag("screen-chat")
        wait("the run's conversation opens") { server.requests("GET", "/chat/conversations/c9").isNotEmpty() }
    }

    // ---- Settings ----

    @Test fun whatHoldsForEveryChatIsSetInOnePlace() {
        open("chat-settings", "chat-settings-page")
        compose.screenshot("chat-settings")
        compose.onNodeWithTag("own-instructions-edit").performClick()
        compose.waitForTag("instructions-sheet-field")
        compose.onNodeWithTag("instructions-sheet-field").performTextInput("Short answers.")
        compose.onNodeWithTag("instructions-sheet-save").performClick()
        wait("they are saved") { settings.getString("instructions") == "Short answers." }
        assertEquals(TimeZone.getDefault().id, settings.getString("time_zone"))
        wait("the sheet is gone") { !compose.exists("instructions-sheet") }

        val page = compose.onNodeWithTag("chat-settings-page")
        page.performScrollToNode(hasTestTag("memory-switch"))
        compose.onNodeWithTag("memory-switch").assertIsOn().performClick()
        wait("memory is off") { !settings.getBoolean("memory_enabled") }
        page.performScrollToNode(hasTestTag("recaps-switch"))
        compose.onNodeWithTag("recaps-switch").assertIsNotEnabled()
        page.performScrollToNode(hasTestTag("memory-switch"))
        compose.onNodeWithTag("memory-switch").performClick()
        wait("memory is on again") { settings.getBoolean("memory_enabled") }
        page.performScrollToNode(hasTestTag("chat-recap-delete"))
        compose.screenshot("chat-settings-notes")
        compose.onAllNodesWithTag("chat-recap-delete").onFirst().performClick()
        confirm()
        wait("the note is gone") { "Grew red roses." !in recaps }
        page.performScrollToNode(hasTestTag("recaps-switch"))
        compose.onNodeWithTag("recaps-switch").assertIsOn().performClick()
        wait("no more notes") { !settings.getBoolean("recaps_enabled") }
        page.performScrollToNode(hasTestTag("memory-add"))
        assertEquals("the switch keeps the instructions", "Short answers.", settings.getString("instructions"))
        compose.onNodeWithTag("memory-add").performScrollTo().performClick()
        compose.waitForTag("memory-sheet-field")
        compose.onNodeWithTag("memory-sheet-field").performTextInput("Has two cats")
        compose.onNodeWithTag("memory-sheet-save").performClick()
        wait("it is remembered") { "Has two cats" in memories }
        wait("the sheet is gone") { !compose.exists("memory-sheet") }
        page.performScrollToNode(hasTestTag("chat-memory-delete"))
        compose.onAllNodesWithTag("chat-memory-delete").onFirst().performClick()
        confirm()
        wait("the first one is forgotten") { "Sails a Folkboat" !in memories }

        page.performScrollToNode(hasTestTag("settings-model"))
        compose.onNodeWithTag("settings-model").performClick()
        compose.waitForTag("model-haiku")
        compose.onNodeWithTag("model-haiku").performClick()
        wait("the model is saved") { settings.optJSONObject("selection")?.getString("model") == "haiku" }
    }

    @Test fun speakingIsSetUpAndItsVoiceChosen() {
        open("chat-settings", "chat-settings-page")
        compose.onNodeWithTag("chat-settings-page").performScrollToNode(hasTestTag("settings-voice"))
        compose.waitForTag("voice-prepare")
        compose.screenshot("chat-settings-voice")
        compose.onNodeWithTag("voice-prepare").performScrollTo().performClick()
        compose.waitForTag("voice-progress")
        voice = voice.replace("\"done\":0", "\"done\":550000000")
        wait("the page asks again by itself") { compose.onAllNodes(hasTestTag("voice-progress") and hasText("550", substring = true)).fetchSemanticsNodes().isNotEmpty() }
        compose.screenshot("chat-settings-download")
        voice = voice.replace("downloading", "ready")
        wait("it is ready") { !compose.exists("voice-download") }
        compose.onNodeWithTag("voice-name").performScrollTo().performClick()
        compose.waitForTag("voice:M1")
        compose.onNodeWithTag("voice:M1").performClick()
        wait("the voice is kept") { server.graph.session.value!!.chatPrefs.voice.value.name == "M1" }
        assertFalse(compose.exists("voice-prepare"))
    }
}
