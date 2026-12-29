package io.uggs.orchestrator.chat

import io.uggs.orchestrator.chat.data.AttachProblem
import io.uggs.orchestrator.chat.data.AttachmentState
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatDrafts
import io.uggs.orchestrator.chat.data.ChatLimits
import io.uggs.orchestrator.chat.data.ChatRepository
import io.uggs.orchestrator.chat.data.CreateRequest
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Outcome
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.Selection
import io.uggs.orchestrator.chat.data.SendRequest
import io.uggs.orchestrator.chat.data.Thread
import io.uggs.orchestrator.chat.data.files
import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonNull
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.concurrent.TimeUnit

class ChatRepositoryTest {
    @get:Rule val tmp = TemporaryFolder()
    private val api = MockApi()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    @After fun close() { scope.cancel(); api.close() }

    private fun writer(name: String) = BlobWriter(EncryptedFileStore(tmp.root.resolve(name), testCipher(), ChatRepository.MAX_BYTES)).also { scope.launch { it.drain() } }
    private val cache by lazy { writer("chat") }
    private fun repo(writer: BlobWriter = cache, owner: String = "me") = ChatRepository(scope, ChatApi(api.client()), writer, owner, { 0L }, lingerMs = 0)

    private fun row(id: String, extra: String = "") = """{"id":"$id","title":"$id","created_at":"","updated_at":"2026-12-29T10:00:00Z"$extra}"""
    private fun message(id: String, role: String, text: String, parent: String?, status: String = "complete") =
        """{"id":"$id","parent_id":${parent?.let { "\"$it\"" }},"role":"$role","status":"$status","parts":${if (text.isEmpty()) "[]" else """[{"type":"text","text":"$text"}]"""},"files":[],"siblings":["$id"]}"""
    private fun detail(id: String, messages: String, run: String = "null", extra: String = "") = ok("""{"conversation":${row(id, extra)},"messages":[$messages],"run":$run,"documents":[]}""")
    private val run = """{"id":"a1","message_id":"a1","started_at":""}"""
    private fun stream(vararg blocks: String) = MockResponse().setHeader("Content-Type", "text/event-stream").setBody(blocks.joinToString("") { "$it\n\n" })
    private suspend fun ChatRepository.until(id: String, test: (Thread) -> Boolean): Thread = withTimeout(5_000) { watch(id).first(test) }
    private val selection = Selection("claude", "opus")

    @Test fun aNewConversationIsMadeSentAndFollowedToItsEnd() = runBlocking {
        api.on("POST /chat/conversations", ok("{}")).on("GET /chat/conversations", ok("""{"conversations":[${row("c")}],"next_cursor":null}"""))
            .on("POST /chat/conversations/c/messages", ok("""{"message":${message("q1", "user", "Hallo?", null)},"answer":${message("a1", "assistant", "", "q1", "running")},"run":$run}"""))
            .on("GET /chat/conversations/c", detail("c", message("q1", "user", "Hallo?", null) + "," + message("a1", "assistant", "", "q1", "running"), run))
            .on("GET /chat/runs/a1/events", stream("id: 1\nevent: delta\ndata: {\"part\":0,\"type\":\"text\",\"text\":\"Hallo\"}").setSocketPolicy(SocketPolicy.KEEP_OPEN))
        val repo = repo()
        val request = SendRequest("m1", null, "Hallo?", emptyList(), selection, true, "chat")
        assertTrue(repo.send("c", CreateRequest("c", selection), request) is Outcome.Done)
        val body = parseObject(api.calls("POST /chat/conversations/c/messages").single().body.readUtf8())!!
        assertEquals("the first message says that it follows nothing", JsonNull, body["parent_id"])
        assertEquals(listOf("Hallo?", "Hallo"), repo.until("c") { it.live?.lastId == 1L }.messages.map { it.text })

        // Whoever comes back reads a conversation that still runs, and only then its end.
        withTimeout(5_000) { while (repo.watched("c") || api.calls("GET /chat/conversations/c").isEmpty()) kotlinx.coroutines.delay(10) }
        api.on("GET /chat/conversations/c", detail("c", message("q1", "user", "Hallo?", null) + "," + message("a1", "assistant", "", "q1", "running"), run),
            detail("c", message("q1", "user", "Hallo?", null) + "," + message("a1", "assistant", "Hallo Chris", "q1")))
            .on("GET /chat/runs/a1/events", stream("id: 2\nevent: delta\ndata: {\"part\":0,\"type\":\"text\",\"text\":\" Chris\"}", "id: 3\nevent: done\ndata: {\"message\":${message("a1", "assistant", "Hallo Chris", "q1")}}"))
        val end = repo.until("c") { it.detail?.run == null && it.detail != null }
        assertEquals("Hallo Chris", end.messages.last().text)
        assertEquals("1", api.calls("GET /chat/runs/a1/events")[1].getHeader("Last-Event-ID"))
    }

    @Test fun aRefusedCreationSendsNothing() = runBlocking {
        api.on("POST /chat/conversations", error(503, "chat_disabled"))
        val refused = repo().send("c", CreateRequest("c"), SendRequest("m1", null, "x", emptyList(), selection, false, "chat"))
        assertEquals("chat_disabled", (refused as Outcome.Refused).error.errorCode)
        assertTrue(api.calls("POST /chat/conversations/c/messages").isEmpty())
    }

    @Test fun nobodyWatchesNobodyFollows() = runBlocking {
        api.on("GET /chat/conversations/c", detail("c", message("a1", "assistant", "", null, "running"), run))
            .on("GET /chat/runs/a1/events", stream("id: 1\nevent: delta\ndata: {\"part\":0,\"type\":\"text\",\"text\":\"H\"}").setBodyDelay(0, TimeUnit.SECONDS))
        val repo = repo()
        repo.load("c")
        assertFalse(repo.watched("c"))
        assertTrue("the server can say so with a push", api.calls("GET /chat/runs/a1/events").isEmpty())
        repo.until("c") { it.live != null }
        assertTrue(api.calls("GET /chat/runs/a1/events").isNotEmpty())
        withTimeout(5_000) { while (repo.watched("c")) kotlinx.coroutines.delay(10) }
    }

    @Test fun aRefusedChangeIsTakenBack() = runBlocking {
        api.on("GET /chat/conversations", ok("""{"conversations":[${row("c")}],"next_cursor":null}""")).on("PATCH /chat/conversations/c", error(500, "boom"), ok("{}"))
        val repo = repo()
        repo.refreshList()
        assertEquals("boom", repo.pin("c", true)?.errorCode)
        assertFalse(repo.list.value.data!!.rows.single().pinned)
        assertNull(repo.move("c", null))
        assertEquals("""{"project_id":null}""", api.calls("PATCH /chat/conversations/c")[1].body.readUtf8())
    }

    @Test fun aDecidedCardStaysDecidedWhileTheAnswerIsStillWritten() = runBlocking {
        val card = { state: String -> """{"id":"k","kind":"request_work","title":"Give Sabina a task","text":"Do it","confirm":"Send task","state":"$state"}""" }
        api.on("GET /chat/conversations/c", detail("c", """{"id":"a1","role":"assistant","status":"running","parts":[{"type":"action","action":${card("pending")}}]}""", run))
            .on("GET /chat/runs/a1/events", stream("id: 1\nevent: part\ndata: {\"part\":0,\"value\":{\"type\":\"action\",\"action\":${card("pending")}}}").setSocketPolicy(SocketPolicy.KEEP_OPEN))
            .on("POST /chat/actions/k/decision", ok(card("done")))
        val repo = repo()
        val watching = scope.launch { repo.watch("c").collect {} }
        repo.until("c") { it.live != null }
        assertTrue(repo.decide("c", "k", true, null) is Outcome.Done)
        assertEquals("done", (repo.peek("c")!!.messages.single().parts.single() as Part.Action).action.state)
        assertEquals("""{"approve":true}""", api.calls("POST /chat/actions/k/decision").single().body.readUtf8())
        watching.cancel()
    }

    @Test fun withoutNetworkTheLastConversationsAreThereAndATemporaryOneIsNot() = runBlocking {
        api.on("GET /chat/conversations", ok("""{"conversations":[${row("c")}],"next_cursor":null}"""))
            .on("GET /chat/conversations/c", detail("c", message("q1", "user", "Hallo?", null)))
            .on("GET /chat/conversations/t", detail("t", message("q2", "user", "Geheim", null), extra = ""","temporary_until":"2026-12-30T10:00:00Z""""))
        val first = repo()
        first.refreshList()
        first.until("c") { it.detail != null }
        first.until("t") { it.detail != null }
        first.refreshList()
        first.saveNow(); cache.flush()
        val later = repo(BlobWriter(EncryptedFileStore(tmp.root.resolve("chat"), testCipher(), ChatRepository.MAX_BYTES)))
        later.restoreCache()
        assertEquals(listOf("c"), later.list.value.data!!.rows.map { it.id })
        assertEquals("Hallo?", later.peek("c")!!.messages.single().text)
        assertNull(later.peek("t"))
        val stranger = repo(BlobWriter(EncryptedFileStore(tmp.root.resolve("chat"), testCipher(), ChatRepository.MAX_BYTES)), owner = "somebody else")
        stranger.restoreCache()
        assertNull(stranger.list.value.data)
    }

    @Test fun aChangeReadsOnlyWhatIsOnTheScreen() = runBlocking {
        api.on("GET /chat/status", ok("""{"enabled":true,"available":true,"engines":[]}""")).on("GET /chat/conversations", ok("""{"conversations":[],"next_cursor":null}"""))
            .on("GET /chat/conversations/c", detail("c", "")).on("GET /chat/conversations/d", detail("d", ""))
        val repo = repo()
        repo.load("d")
        val watching = scope.launch { repo.watch("c").collect {} }
        repo.until("c") { it.detail != null }
        val before = api.calls("GET /chat/conversations/c").size
        repo.onChanged(setOf("c", "d"))
        assertEquals(before + 1, api.calls("GET /chat/conversations/c").size)
        assertEquals(1, api.calls("GET /chat/conversations/d").size)
        watching.cancel()
    }

    // ---- Drafts ----

    private fun drafts(name: String = "drafts", owner: String = "me") = writer(name).let { it to ChatDrafts(scope, ChatApi(api.client()), it, owner) }
    private suspend fun ChatDrafts.settled(key: String) = withTimeout(5_000) { draft(key).first { !it.uploading } }

    @Test fun wordsSurviveARestartAndAreNobodyElses() = runBlocking {
        val (writer, drafts) = drafts()
        drafts.setText("c", "Halb fertig")
        drafts.saveNow(); writer.flush()
        assertEquals("Halb fertig", drafts().second.apply { restore() }.current("c").text)
        assertEquals("", drafts(owner = "somebody else").second.apply { restore() }.current("c").text)
    }

    @Test fun aQuestionAskedAgainLetsTheDraftWait() = runBlocking {
        val (writer, drafts) = drafts()
        val question = Message("m", role = "user", parts = listOf(Part.Text("Wie lange kocht ein Ei?")))
        drafts.typed("c", "Halb fertig")
        drafts.edit("c", question)
        drafts.edit("c", question.copy(id = "n"))
        assertEquals("Wie lange kocht ein Ei?" to "n", drafts.current("c").let { it.text to it.editing?.id })
        drafts.saveNow(); writer.flush()
        assertEquals("the app was ended in the middle of it", "Halb fertig", drafts().second.apply { restore() }.current("c").text)
        drafts.stopEditing("c")
        assertEquals("Halb fertig" to null, drafts.current("c").let { it.text to it.editing })

        drafts.edit("c", question)
        val before = drafts.current("c")
        drafts.sending("c")
        drafts.sent("c", before)
        assertEquals("Halb fertig", drafts.current("c").text)
        assertNull(drafts.current("c").editing)
        assertTrue(drafts.current("c").let { !it.sending && it.revision > before.revision })
    }

    @Test fun aSendWhoseAnswerWasLostGoesAgainUnderItsIds() {
        val (_, drafts) = drafts()
        val first = drafts.ticket("c", listOf("p", "Hallo"), "c")
        assertEquals("c", first.conversation)
        assertEquals(first, drafts.ticket("c", listOf("p", "Hallo"), "c"))
        assertTrue("other words are another message", drafts.ticket("c", listOf("p", "Hallo?"), "c").message != first.message)
        val new = drafts.ticket(ChatDrafts.NEW, listOf(null, "Hallo"), null)
        assertEquals(new.conversation, drafts.ticket(ChatDrafts.NEW, listOf(null, "Hallo"), null).conversation)
        drafts.typed(ChatDrafts.NEW, "Hallo")
        drafts.notSent(ChatDrafts.NEW, AppError.NotFound(null))
        assertTrue("the failure waits for whoever comes back", drafts.current(ChatDrafts.NEW).notSent != null)
        drafts.sent(ChatDrafts.NEW, drafts.current(ChatDrafts.NEW))
        assertTrue("the same words later are a new message", drafts.ticket(ChatDrafts.NEW, listOf(null, "Hallo"), null).message != new.message)
    }

    @Test fun longWordsAreKeptAndThoseOfATemporaryChatAreNot() = runBlocking {
        val writer = writer("long")
        val drafts = ChatDrafts(scope, ChatApi(api.client()), writer, "me") { it == "t" }
        val long = "x".repeat(200_000)
        drafts.typed("a", long); drafts.typed("b", long); drafts.typed("c", "kurz"); drafts.typed("t", "geheim")
        drafts.saveNow(); writer.flush()
        val later = ChatDrafts(scope, ChatApi(api.client()), writer("long"), "me").apply { restore() }
        assertEquals("the newest first, as many as fit", listOf("", long, "kurz", ""), listOf("a", "b", "c", "t").map { later.current(it).text })
    }

    @Test fun aConversationIsFreshOnlyOnceTheServerWasAsked() = runBlocking {
        val withFile = """{"id":"q1","role":"user","status":"complete","parts":[],"files":[{"id":"f1","name":"a.txt"}],"siblings":["q1"]}"""
        suspend fun wait(test: () -> Boolean) = withTimeout(5_000) { while (!test()) kotlinx.coroutines.delay(10) }
        api.on("GET /chat/conversations/c", error(500, "x"), detail("c", withFile))
        val gone = mutableListOf<String>()
        val repo = ChatRepository(scope, ChatApi(api.client()), cache, "me", { 0L }, lingerMs = 0, onGone = { gone += it.files() })
        val watching = scope.launch { repo.watch("c").collect { } }
        wait { repo.peek("c")?.error != null }
        assertFalse(repo.peek("c")!!.fresh)
        repo.load("c")
        assertTrue(repo.peek("c")!!.fresh)
        watching.cancel()
        wait { !repo.watched("c") }
        api.on("GET /chat/conversations/c", error(404, "not_found"))
        val again = scope.launch { repo.watch("c").collect { } }
        wait { repo.peek("c")?.error is AppError.NotFound }
        assertEquals("what was kept of its files goes with it", listOf("f1"), gone)
        again.cancel()
    }

    @Test fun filesAreSentAtOnceAndGoWithTheMessage() = runBlocking {
        api.on("POST /chat/files", ok("""{"id":"f1","name":"plan.pdf","media_type":"application/pdf","size_bytes":3,"kind":"pdf"}"""), error(409, "chat_file_type"), ok("""{"id":"f2","name":"b.bin"}"""))
            .on("DELETE /chat/files/f2", ok("{}"))
        val (_, drafts) = drafts()
        fun file(name: String, text: String = "abc") = tmp.newFile().apply { writeText(text) } to name
        val limits = ChatLimits(files = 2, fileBytes = 10)
        assertEquals(AttachProblem.Empty("leer"), file("leer", "").let { drafts.add("c", it.first, it.second, "text/plain", limits) })
        assertEquals(AttachProblem.TooLarge("groß", 0), file("groß", "x".repeat(11)).let { drafts.add("c", it.first, it.second, "text/plain", limits) })
        val plan = file("plan für Übermorgen.pdf")
        assertNull(drafts.add("c", plan.first, plan.second, "application/pdf", limits))
        assertEquals("f1", drafts.settled("c").files.single().file!!.id)
        val request = api.calls("POST /chat/files").single()
        assertEquals("/companion/v1/chat/files?name=plan+f%C3%BCr+%C3%9Cbermorgen.pdf", request.path)
        assertEquals("application/pdf", request.getHeader("Content-Type"))
        assertEquals("abc", request.body.readUtf8())
        assertFalse("the copy on the phone has done its work", plan.first.exists())

        val second = file("b.bin")
        drafts.add("c", second.first, second.second, "application/octet-stream", limits)
        assertEquals(AttachProblem.TooMany(2), file("c").let { drafts.add("c", it.first, it.second, "text/plain", limits) })
        val failed = drafts.settled("c").files.last()
        assertEquals(AttachmentState.Failed, failed.state)
        drafts.retry("c", failed.key)
        assertEquals("f2", drafts.settled("c").files.last().file!!.id)

        drafts.typed("c", "Schau mal")
        val sent = drafts.current("c")
        drafts.typed("c", "Schau mal, und noch was")
        drafts.sent("c", sent)
        assertEquals("what was typed meanwhile stays", "Schau mal, und noch was", drafts.current("c").text)
        assertTrue(drafts.current("c").files.isEmpty())
        assertEquals("the field is not told its own words", sent.revision, drafts.current("c").revision)
        drafts.sent("c", drafts.current("c"))
        assertEquals("", drafts.current("c").text)
        assertTrue("but that they are gone", drafts.current("c").revision > sent.revision)
    }

    @Test fun aRemovedFileIsAlsoDroppedOnTheServer() = runBlocking {
        api.on("POST /chat/files", ok("""{"id":"f1"}""")).on("DELETE /chat/files/f1", ok("{}"))
        val (_, drafts) = drafts()
        drafts.add("new", tmp.newFile().apply { writeText("a") }, "a.txt", "text/plain", ChatLimits())
        drafts.remove("new", drafts.settled("new").files.single().key)
        withTimeout(5_000) { while (api.calls("DELETE /chat/files/f1").isEmpty()) kotlinx.coroutines.delay(10) }
        assertTrue(drafts.current("new").files.isEmpty())
    }
}
