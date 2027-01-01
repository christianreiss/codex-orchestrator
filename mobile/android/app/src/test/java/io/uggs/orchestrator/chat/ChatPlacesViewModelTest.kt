package io.uggs.orchestrator.chat

import io.uggs.orchestrator.app.SessionDeps
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.ChatPrefs
import io.uggs.orchestrator.chat.ui.ChatSettingsViewModel
import io.uggs.orchestrator.chat.ui.ChatTasksViewModel
import io.uggs.orchestrator.chat.ui.ProjectViewModel
import io.uggs.orchestrator.chat.ui.Repeat
import io.uggs.orchestrator.core.store.Connection
import io.uggs.orchestrator.core.store.MemoryStore
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.json
import io.uggs.orchestrator.support.MockApi.Companion.ok
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** The three pages without their screens, against a server that speaks the protocol. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatPlacesViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockApi()
    private lateinit var session: SessionGraph

    @Before fun open() {
        Dispatchers.setMain(Dispatchers.Default.limitedParallelism(1))
        server.on("GET /chat/status", ok(status("ready", 0)))
        server.on("GET /chat/conversations", ok("""{"conversations":[],"next_cursor":null}"""))
        server.on("GET /chat/projects", ok("""{"projects":[{"id":"p1","name":"Boat"}]}"""))
        server.on("GET /chat/memories", ok("""{"memories":[]}"""))
        server.on("GET /chat/settings", ok("""{"instructions":"","memory_enabled":true,"selection":null,"time_zone":null}"""))
        session = SessionGraph(Connection(server.url, "token", "d1"), SessionDeps(server.http, tmp.root, testCipher(), MutableStateFlow(true), Clock.System, MemoryStore()))
    }
    @After fun close() { session.close(); server.close(); Dispatchers.resetMain() }

    private fun status(voice: String, done: Long) = """{"enabled":true,"available":true,"engines":[],"voice":{"state":"$voice","bytes":100,"done":$done,"voices":["F1","M1"]}}"""
    private suspend fun until(what: String, check: () -> Boolean) = try { withTimeout(8_000) { while (!check()) delay(10) } } catch (e: kotlinx.coroutines.TimeoutCancellationException) { throw AssertionError("Not in time: $what") }

    private fun project(instructions: String, version: String, files: String = "") =
        """{"project":{"id":"p1","name":"Boat","instructions":"$instructions","instructions_version":"$version","writable":true},"files":[$files],"memories":[]}"""

    @Test fun theOwnInstructionsSurviveSomebodyElsesChange() = runBlocking {
        server.on("GET /chat/projects/p1", ok(project("Old", "v1")))
        server.on("PATCH /chat/projects/p1", json(409, """{"status":"error","message":"changed","code":"chat_project_changed","instructions":"Theirs","instructions_version":"v2"}"""),
            ok("""{"id":"p1","name":"Boat","instructions":"Mine","instructions_version":"v3","writable":true}"""))
        val vm = ProjectViewModel(session, "p1")
        val page = launch { vm.watch() }
        until("the project is there") { vm.ui.value.project != null }
        vm.write()
        vm.instructions.set("Mine")
        vm.instructions.save()
        until("the page says what stands there") { vm.instructions.writing.value?.theirs?.text == "Theirs" }
        assertEquals("Mine", vm.instructions.writing.value!!.text)
        assertEquals("nothing was overwritten", "Old", vm.ui.value.project!!.instructions)
        vm.instructions.insist()
        until("it is saved") { vm.instructions.writing.value == null }
        assertEquals("Mine", vm.ui.value.project!!.instructions)
        assertEquals(listOf("v1", "v2"), server.calls("PATCH /chat/projects/p1").map { Regex("\"instructions_version\":\"(.+?)\"").find(it.body.readUtf8())!!.groupValues[1] })
        page.cancelAndJoin()
    }

    @Test fun aFileIsReplacedOnlyAfterAQuestion() = runBlocking {
        server.on("GET /chat/projects/p1", ok(project("", "v1")))
        server.on("POST /chat/files", json(409, """{"status":"error","message":"taken","code":"chat_project_file_exists","file":{"id":"f7","name":"plan.md"}}"""),
            ok("""{"id":"f8","name":"plan.md"}"""))
        val vm = ProjectViewModel(session, "p1")
        val picked = tmp.newFile("picked").apply { writeText("new plan") }
        vm.add(picked, "plan.md", "text/markdown")
        until("it asks") { vm.ui.value.taken.isNotEmpty() && vm.ui.value.uploading.isEmpty() }
        assertTrue("the file waits for the answer", picked.exists())
        vm.replaceTaken()
        until("it is replaced") { server.calls("POST /chat/files").size == 2 && vm.ui.value.uploading.isEmpty() }
        assertTrue(server.calls("POST /chat/files").last().path!!.contains("replaces=f7"))
        until("nothing stays on the device") { !picked.exists() }
        assertTrue(vm.ui.value.taken.isEmpty() && vm.ui.value.refused.isEmpty())
    }

    @Test fun aFileThatBecameTheInstructionsIsSaidAndOneTooLargeIsNotSent() = runBlocking {
        server.on("GET /chat/projects/p1", ok(project("", "v1")))
        server.on("GET /chat/status", ok("""{"enabled":true,"available":true,"limits":{"file_bytes":4}}"""))
        server.on("POST /chat/files", json(200, """{"status":"ok","data":null}"""))
        session.chat.refreshStatus()
        val vm = ProjectViewModel(session, "p1")
        val large = tmp.newFile("large").apply { writeText("12345") }
        vm.add(large, "large.txt", "text/plain")
        assertEquals(listOf("large.txt"), vm.ui.value.tooLarge)
        assertFalse(large.exists())
        vm.add(tmp.newFile("small").apply { writeText("1") }, "INSTRUCTIONS.md", "text/markdown")
        until("it says so") { vm.ui.value.becameInstructions == "INSTRUCTIONS.md" }
        assertEquals(1, server.calls("POST /chat/files").size)
    }

    private fun task(enabled: Boolean) = """{"id":"t1","name":"News","prompt":"What is new?","timing":{"kind":"cron","at":null,"cron":"0 7 * * *","interval_minutes":null,"time_zone":"UTC"},"selection":null,"web_search":true,
        "mode":"chat","project_id":null,"same_chat":false,"enabled":$enabled,"next_at":null,"last_at":null,"conversation_id":null,"created_at":"2026-12-01T00:00:00Z"}"""

    @Test fun aTaskIsSwitchedRunAndDeleted() = runBlocking {
        server.on("GET /chat/tasks", ok("""{"tasks":[${task(true)}]}"""))
        server.on("PUT /chat/tasks/t1", ok(task(false)))
        server.on("POST /chat/tasks/t1/run", json(409, """{"status":"error","message":"An answer is still running","code":"chat_run_active"}"""), ok("""{"conversation_id":"c9"}"""))
        server.on("DELETE /chat/tasks/t1", ok("""{"deleted":true}"""))
        val vm = ChatTasksViewModel(session)
        val page = launch { vm.watch() }
        until("the list is there") { vm.ui.value.tasks?.size == 1 }
        fun shown() = vm.ui.value.tasks!!.single()
        vm.switch(shown(), false)
        until("it is off") { !shown().enabled && vm.ui.value.busy.isEmpty() }
        vm.run(shown())
        until("the refusal stands at its task") { vm.ui.value.problem?.at == "t1" }
        val started = async { withTimeout(8_000) { vm.started.first() } }
        until("it is free again") { vm.ui.value.busy.isEmpty() }
        vm.run(shown())
        assertEquals("c9", started.await())
        page.cancelAndJoin()
        until("it is free again") { vm.ui.value.busy.isEmpty() }
        vm.delete(shown())
        until("it is gone") { vm.ui.value.tasks!!.isEmpty() }
    }

    @Test fun theFormAsksForTheNextTimesAndKeepsWhatWasRefused() = runBlocking {
        server.on("GET /chat/tasks", ok("""{"tasks":[]}"""))
        server.on("POST /chat/tasks/preview", ok("""{"next":["2027-01-01T06:00:00.000Z"]}"""), json(422, """{"status":"error","message":"This time never comes","code":"validation_failed"}"""))
        server.on("POST /chat/tasks", json(422, """{"status":"error","message":"A task runs at most every 15 minutes","code":"validation_failed"}"""), ok(task(true)))
        val vm = ChatTasksViewModel(session)
        vm.write(null)
        until("the next times are there") { vm.form.value?.next?.size == 1 }
        vm.edit { it.copy(timing = it.timing.copy(repeat = Repeat.Cron, cron = "0 0 31 2 *")) }
        until("the server says that it never comes") { vm.form.value?.impossible?.serverMessage == "This time never comes" }
        vm.edit { it.copy(name = "News", prompt = "What is new?") }
        vm.close()
        assertNull(vm.form.value)
        vm.write(null)
        assertEquals("a half written task waits", "What is new?", vm.form.value!!.prompt)
        vm.save()
        until("the reason stands in the form") { vm.form.value?.error != null }
        assertEquals("News", vm.form.value!!.name)
        vm.save()
        until("it is saved") { vm.form.value == null }
        vm.write(null)
        assertEquals("the next one begins empty", "", vm.form.value!!.name)
    }

    @Test fun aRunningDownloadIsAskedAboutOnlyWhileThePageIsOpen() = runBlocking {
        server.on("GET /chat/status", ok(status("missing", 0)))
        val vm = ChatSettingsViewModel(session)
        val page = launch { vm.watch() }
        until("the page is there") { vm.ui.value.settings != null && vm.status.value.data?.voice?.state == "missing" }
        val before = server.calls("GET /chat/status").size
        delay(2_300)
        assertEquals("without a download nobody asks", before, server.calls("GET /chat/status").size)
        server.on("POST /chat/voice/prepare", ok("""{"state":"downloading","bytes":100,"done":0,"voices":[]}"""))
        server.on("GET /chat/status", ok(status("downloading", 10)), ok(status("downloading", 60)), ok(status("ready", 100)))
        vm.prepareVoice()
        until("it moves by itself") { vm.status.value.data?.voice?.done == 60L }
        until("it is ready") { vm.status.value.data?.voice?.ready == true }
        val asked = server.calls("GET /chat/status").size
        delay(2_300)
        assertEquals("then nobody asks any more", asked, server.calls("GET /chat/status").size)
        page.cancelAndJoin()
    }

    @Test fun aSwitchTheServerRefusesGoesBack() = runBlocking {
        server.on("PUT /chat/settings", 500, """{"status":"error","message":"no"}""")
        val vm = ChatSettingsViewModel(session)
        val page = launch { vm.watch() }
        until("the page is there") { vm.ui.value.settings != null }
        vm.setMemory(false)
        assertFalse("it moves at once", vm.ui.value.settings!!.memoryEnabled)
        until("and back with the reason") { vm.ui.value.settings!!.memoryEnabled && vm.ui.value.problem?.at == "memory" }
        page.cancelAndJoin()
    }

    @Test fun theNotesOfOtherChatsAreReadToTheirEndAndGoOneByOne() = runBlocking {
        server.on("GET /chat/settings", ok("""{"instructions":"","memory_enabled":true,"recaps_enabled":true}"""))
        server.on("GET /chat/recaps", ok("""{"recaps":[{"conversation_id":"a","title":"Garden","gist":"Grew red roses.","points":["Rugosa"],"updated_at":"2026-12-31T10:00:00Z"}],"next_cursor":50}"""), ok("""{"recaps":[{"conversation_id":"b","gist":"Has a horse."}],"next_cursor":null}"""))
        server.on("DELETE /chat/recaps/a", ok("""{"deleted":true}"""))
        server.on("PUT /chat/settings", ok("""{}"""))
        val vm = ChatSettingsViewModel(session)
        val page = launch { vm.watch() }
        until("both pages are there") { vm.ui.value.recaps?.map { it.conversationId } == listOf("a", "b") && vm.ui.value.settings != null }
        vm.forget(vm.ui.value.recaps!!.first())
        until("one is gone") { vm.ui.value.recaps?.map { it.gist } == listOf("Has a horse.") }
        vm.setRecaps(false)
        until("the switch is saved") { server.calls("PUT /chat/settings").isNotEmpty() }
        assertEquals(false, vm.ui.value.settings!!.recapsEnabled)
        page.cancelAndJoin()
    }

    @Test fun theSpeedOfTheVoiceIsKeptExactly() {
        val store = MemoryStore()
        for (speed in listOf(0.7, 1.05, 1.1, 1.15, 1.3)) {
            ChatPrefs(store).setVoice(ChatPrefs.Voice("M3", speed))
            assertEquals(ChatPrefs.Voice("M3", speed), ChatPrefs(store).voice.value)
        }
    }
}
