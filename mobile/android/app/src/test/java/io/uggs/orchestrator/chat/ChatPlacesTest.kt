package io.uggs.orchestrator.chat

import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatTask
import io.uggs.orchestrator.chat.data.Mode
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.Timing
import io.uggs.orchestrator.chat.ui.Theirs
import io.uggs.orchestrator.chat.ui.Writing
import io.uggs.orchestrator.chat.ui.Writer
import io.uggs.orchestrator.chat.ui.changeSettings
import io.uggs.orchestrator.chat.ui.instructionsChange
import io.uggs.orchestrator.chat.ui.takenBy
import io.uggs.orchestrator.chat.ui.taskForm
import io.uggs.orchestrator.chat.ui.theirInstructions
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.json
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.time.LocalDate
import java.time.ZoneId

/** Projects, tasks and settings of Iris Chat as the server speaks them: its schemas are strict, and its refusals carry what stands there now. */
class ChatPlacesTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockApi()
    private val api = ChatApi(server.client())
    private val berlin = ZoneId.of("Europe/Berlin")
    private val today = LocalDate.of(2026, 12, 29)
    @After fun close() = server.close()

    private fun body(route: String): JsonObject = Json.parseToJsonElement(server.calls(route).last().body.readUtf8()).jsonObject
    private fun file() = tmp.newFile().apply { writeText("hello") }

    // ---- Tasks ----

    private val stored = """{"id":"t1","name":"News","prompt":"What is new?","timing":{"kind":"cron","at":null,"cron":"0 7 * * *","interval_minutes":null,"time_zone":"Asia/Tokyo"},
        "selection":null,"web_search":true,"mode":"research","project_id":null,"same_chat":true,"enabled":true,"next_at":"2026-12-30T22:00:00Z","last_at":null,"conversation_id":null,"created_at":"2026-12-01T00:00:00Z"}"""
    /** `taskSchema` and `timingSchema` in api/src/services/chat/contracts.ts. */
    private val taskFields = setOf("name", "prompt", "timing", "selection", "web_search", "mode", "project_id", "same_chat", "enabled")
    private val timingFields = setOf("kind", "at", "cron", "interval_minutes", "time_zone")

    @Test fun aTaskGoesBackWithoutWhatOnlyTheServerSays() = runBlocking {
        server.on("GET /chat/tasks", ok("""{"tasks":[$stored]}"""))
        server.on("PUT /chat/tasks/t1", ok(stored))
        val task = (api.tasks() as ApiResult.Ok).value.tasks.single()
        api.saveTask(task.id, task.input.copy(enabled = false))
        val sent = body("PUT /chat/tasks/t1")
        assertTrue("the schema is strict: ${sent.keys}", taskFields.containsAll(sent.keys))
        assertTrue(timingFields.containsAll(sent.getValue("timing").jsonObject.keys))
        assertFalse(sent.getValue("enabled").jsonPrimitive.boolean)
        assertEquals("research", sent.getValue("mode").jsonPrimitive.content)
        assertEquals("switching does not move its clock", "Asia/Tokyo", sent.getValue("timing").jsonObject.getValue("time_zone").jsonPrimitive.content)
    }

    @Test fun aNewTaskIsSentOnceItIsComplete() = runBlocking {
        server.on("POST /chat/tasks", ok(stored))
        val empty = taskForm(null, berlin, today)
        assertNull(empty.input(berlin))
        assertNull("a name alone is not enough", empty.copy(name = "News").input(berlin))
        assertNull(empty.copy(name = "News", prompt = "x".repeat(30_001)).input(berlin))
        val input = empty.copy(name = " News ", prompt = "What is new?", research = true, webSearch = false, selection = Selection("claude", "opus", "high"), project = "p1").input(berlin)!!
        assertTrue("a research searches the web", input.webSearch)
        api.saveTask(null, input)
        val sent = body("POST /chat/tasks")
        assertEquals("News", sent.getValue("name").jsonPrimitive.content)
        assertEquals(Mode.RESEARCH, sent.getValue("mode").jsonPrimitive.content)
        assertEquals("p1", sent.getValue("project_id").jsonPrimitive.content)
        assertEquals("Europe/Berlin", sent.getValue("timing").jsonObject.getValue("time_zone").jsonPrimitive.content)
        assertTrue(taskFields.containsAll(sent.keys))
    }

    @Test fun aTaskKeepsItsClockAndOneThatIsOverRunsAgain() {
        val task = ChatTask("t1", "News", "What is new?", Timing(Timing.CRON, cron = "0 7 * * *", timeZone = "Asia/Tokyo"))
        assertEquals("Asia/Tokyo", taskForm(task, berlin, today).input(berlin)!!.timing.timeZone)
        assertFalse("paused stays paused", taskForm(task.copy(enabled = false), berlin, today).enabled)
        val over = task.copy(timing = Timing(Timing.ONCE, at = "2026-12-01T06:00:00Z", timeZone = "Asia/Tokyo"), enabled = false, lastAt = "2026-12-01T06:00:01Z")
        assertTrue(over.done)
        assertTrue(taskForm(over, berlin, today).enabled)
        assertEquals("a moment is picked on this device's clock", "Europe/Berlin", taskForm(over, berlin, today).input(berlin)!!.timing.timeZone)
    }

    // ---- A project ----

    @Test fun aRefusedChangeSaysWhatStandsThereNow() = runBlocking {
        server.on("PATCH /chat/projects/p1", 409, """{"status":"error","message":"The instructions have changed meanwhile","code":"chat_project_changed","instructions":"Theirs","instructions_version":"v2"}""")
        val mine = Writing("Mine", began = "Old", version = "v1")
        val error = api.patchProject("p1", instructionsChange(mine)).errorOrNull()!!
        assertEquals("""{"instructions":"Mine","instructions_version":"v1"}""", body("PATCH /chat/projects/p1").toString())
        assertEquals(Theirs("Theirs", "v2"), theirInstructions(api, "p1", error))
        assertTrue("nothing has to be asked", server.calls("GET /chat/projects/p1").isEmpty())
        // A shared project only says that it changed.
        server.on("GET /chat/projects/p1", ok("""{"project":{"id":"p1","name":"P","instructions":"From an agent","instructions_version":"v3"},"files":[],"memories":[]}"""))
        assertEquals(Theirs("From an agent", "v3"), theirInstructions(api, "p1", AppError.Conflict("chat_project_changed")))
        assertNull(theirInstructions(api, "p1", AppError.Offline))
    }

    @Test fun aTextThatWasOvertakenAsksOnlyWhenItWasChanged() {
        val now = Theirs("Theirs", "v2")
        assertEquals("an untouched one follows", Writing("Theirs", version = "v2"), Writing("Old", version = "v1").against(now))
        val changed = Writing("Mine", began = "Old", version = "v1")
        assertEquals("the own text stays", "Mine", changed.against(now).text)
        assertEquals(now, changed.against(now).theirs)
        assertNull("the same words are no conflict", changed.against(Theirs("Mine", "v2")).theirs)
        assertNull(changed.against(Theirs("Old", "v1")).theirs)
        assertEquals("not while it is being sent", changed.copy(saving = true), changed.copy(saving = true).against(now))
    }

    @Test fun insistingSendsTheSameTextOnTheNewState() = runBlocking {
        val sent = mutableListOf<Writing>()
        val writer = Writer(CoroutineScope(Dispatchers.Unconfined)) { writing -> sent += writing; if (writing.version == "v1") writing.copy(theirs = Theirs("Theirs", "v2")) else null }
        writer.open("Old", version = "v1")
        writer.set("Mine")
        writer.save()
        assertEquals("Mine", writer.writing.value!!.text)
        assertFalse(writer.writing.value!!.saving)
        writer.insist()
        assertEquals(listOf("v1" to "Mine", "v2" to "Mine"), sent.map { it.version to it.text })
        assertNull("nothing is left to do", writer.writing.value)
    }

    @Test fun aTextSwipedAwayIsStillThereAndCancelDropsIt() = runBlocking {
        val answer = CompletableDeferred<Writing?>()
        val writer = Writer(CoroutineScope(Dispatchers.Unconfined)) { answer.await() }
        writer.open("Old"); writer.close()
        assertNull("an untouched text needs no memory", writer.writing.value)
        writer.open("Old"); writer.set("New"); writer.close()
        assertFalse(writer.writing.value!!.open)
        writer.open("Old")
        assertEquals("New", writer.writing.value!!.text)
        writer.open("Another entry", of = "m2")
        assertEquals("Another entry", writer.writing.value!!.text)
        writer.set("x"); writer.save(); writer.close()
        answer.complete(Writing("x", of = "m2", error = AppError.Offline))
        assertFalse("a refusal does not open the sheet again", writer.writing.value!!.open)
        writer.drop()
        assertNull(writer.writing.value)
    }

    @Test fun aFileMayBecomeTheInstructions() = runBlocking {
        server.on("POST /chat/files", ok("""{"id":"f1","name":"a b.txt","media_type":"text/plain","size_bytes":5,"kind":"text"}"""), json(200, """{"status":"ok","data":null}"""))
        val added = api.addProjectFile("p1", file(), "a b.txt", "text/plain", null) as ApiResult.Ok
        assertEquals("f1", added.value!!.id)
        assertEquals("/companion/v1/chat/files?name=a+b.txt&project=p1", server.requests.last().path)
        val instructions = api.addProjectFile("p1", file(), "INSTRUCTIONS.md", "text/markdown", "f0") as ApiResult.Ok
        assertNull(instructions.value)
        assertTrue(server.requests.last().path!!.endsWith("&project=p1&replaces=f0"))
    }

    @Test fun aNameThatIsTakenNamesTheFileThatWouldGo() = runBlocking {
        server.on("POST /chat/files", 409, """{"status":"error","message":"plan.md is in the project already","code":"chat_project_file_exists","file":{"id":"f7","name":"plan.md"}}""")
        val error = api.addProjectFile("p1", file(), "plan.md", "text/markdown", null).errorOrNull()!!
        assertEquals("f7", takenBy(error))
        assertNull(takenBy(AppError.Conflict("chat_project_connected")))
    }

    // ---- Settings ----

    @Test fun aSettingIsChangedOnWhatIsThereNow() = runBlocking {
        server.on("GET /chat/settings", ok("""{"instructions":"Written elsewhere a minute ago","memory_enabled":true,"selection":{"engine":"claude","model":"opus","effort":null},"time_zone":"UTC"}"""))
        server.on("PUT /chat/settings", ok("{}"))
        val saved = changeSettings(api, berlin) { it.copy(memoryEnabled = false) } as ApiResult.Ok
        val sent = body("PUT /chat/settings")
        assertEquals("Written elsewhere a minute ago", sent.getValue("instructions").jsonPrimitive.content)
        assertFalse(sent.getValue("memory_enabled").jsonPrimitive.boolean)
        assertEquals("opus", sent.getValue("selection").jsonObject.getValue("model").jsonPrimitive.content)
        assertEquals("Europe/Berlin", sent.getValue("time_zone").jsonPrimitive.content)
        assertEquals("Europe/Berlin", saved.value.timeZone)
    }

    @Test fun nothingIsSavedOverSettingsThatCouldNotBeRead() = runBlocking {
        server.on("GET /chat/settings", 500, "{}")
        assertTrue(changeSettings(api, berlin) { it.copy(memoryEnabled = false) } is ApiResult.Err)
        assertTrue(server.calls("PUT /chat/settings").isEmpty())
    }
}
