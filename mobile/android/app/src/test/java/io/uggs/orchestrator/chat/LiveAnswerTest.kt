package io.uggs.orchestrator.chat

import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.RunEnd
import io.uggs.orchestrator.chat.data.RunState
import io.uggs.orchestrator.chat.data.followRun
import io.uggs.orchestrator.chat.data.reduce
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.core.network.AppException
import io.uggs.orchestrator.core.network.ServerEvent
import io.uggs.orchestrator.core.network.ServerEventReader
import io.uggs.orchestrator.support.MockApi
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.flow.toList
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class LiveAnswerTest {
    private fun delta(id: Long, part: Int, text: String, type: String = "text") = ServerEvent(id, "delta", """{"part":$part,"type":"$type","text":"$text"}""")
    private fun done(id: Long, text: String) = ServerEvent(id, "done", """{"message":{"id":"a","role":"assistant","status":"complete","parts":[{"type":"text","text":"$text"}]}}""")

    @Test fun eventsBecomePartsAndARepeatedOneChangesNothing() {
        var state = RunState()
        state = state.reduce(delta(1, 0, "Ich ", "thinking")).reduce(delta(2, 0, "denke", "thinking")).reduce(delta(3, 1, "Hallo"))
        assertEquals(listOf(Part.Thinking("Ich denke"), Part.Text("Hallo")), state.parts)
        assertSame(state, state.reduce(delta(3, 1, "Hallo")))
        assertSame(state, state.reduce(ServerEvent(4, "delta", "no json")))
        state = state.reduce(ServerEvent(4, "part", """{"part":2,"value":{"type":"tool","id":"t","name":"x","label":"Read it","state":"running"}}"""))
        state = state.reduce(ServerEvent(5, "part", """{"part":2,"value":{"type":"tool","id":"t","name":"x","label":"Read it","state":"ok"}}"""))
        assertEquals("ok", (state.parts[2] as Part.Tool).state)
        // A kind of a newer server keeps its place, so that what follows lands where it belongs.
        state = state.reduce(ServerEvent(6, "part", """{"part":3,"value":{"type":"hologram"}}""")).reduce(delta(7, 4, "Ende"))
        assertEquals(listOf(Part.Unknown, Part.Text("Ende")), state.parts.drop(3))
        state = state.reduce(done(8, "Hallo Ende"))
        assertEquals("Hallo Ende", state.done!!.text)
        assertSame("nothing follows the end", state, state.reduce(delta(9, 0, "x")))
    }

    @Test fun unknownPartsOfAStoredMessageAreNoCrash() {
        val message = AppJson.decodeFromString(Message.serializer(), """{"id":"a","parts":[{"type":"hologram","x":1},{"type":"text","text":"Da"}],"later":true}""")
        assertEquals("Da", message.text)
        // And what the device keeps reads back as it was.
        assertEquals(message, AppJson.decodeFromString(Message.serializer(), AppJson.encodeToString(Message.serializer(), message)))
    }

    @Test fun linesBecomeEvents() {
        val reader = ServerEventReader()
        val events = "retry: 1000\n\n: keepalive\n\nid: 7\nevent: delta\ndata: {\"a\":1}\n\ndata: one\ndata: two\n\n".split('\n').mapNotNull(reader::line)
        assertEquals(listOf(ServerEvent(7, "delta", "{\"a\":1}"), ServerEvent(null, "message", "one\ntwo")), events)
    }

    @Test fun aLostStreamIsPickedUpAfterItsLastEvent() = runBlocking {
        val asked = mutableListOf<Long?>()
        val pauses = mutableListOf<Long>()
        val streams = ArrayDeque(listOf(
            flowOf(delta(1, 0, "Eins")),
            flow { throw AppException(AppError.Offline) },
            flow { throw AppException(AppError.Server(502, null)) },
            flowOf(delta(1, 0, "Eins"), delta(2, 0, " zwei"), done(3, "Eins zwei")),
        ))
        val seen = mutableListOf<RunState>()
        val connected = mutableListOf<Boolean>()
        val end = followRun({ asked += it; streams.removeFirst() }, onConnected = { connected += it }, pause = { pauses += it }) { seen += it }
        assertEquals("Eins zwei", (end as RunEnd.Finished).message.text)
        assertEquals(listOf(null, 1L, 1L, 1L), asked)
        assertEquals("it waits longer each time, and starts over once something came", listOf(500L, 1000L, 2000L), pauses)
        assertEquals(listOf(1L, 2L, 3L), seen.map { it.lastId })
        assertEquals(listOf(true, false, false, false, true, true, true), connected)
    }

    @Test fun anAnswerTheServerNoLongerKnowsIsReadFromTheConversation() = runBlocking {
        for (error in listOf(AppError.NotFound(null), AppError.Forbidden(null), AppError.Unauthorized(null)))
            assertEquals(RunEnd.Gone, followRun({ flow { throw AppException(error) } }, pause = { error("no second try") }) {})
    }

    @Test fun theClientReadsAStreamAndAsksForTheRest() = runBlocking {
        MockApi().use { api ->
            api.on("GET /chat/runs/r/events", MockResponse().setHeader("Content-Type", "text/event-stream").setBody("retry: 1000\n\nid: 4\nevent: delta\ndata: {}\n\n"), MockApi.error(404, "not_found"))
            assertEquals(listOf(ServerEvent(4, "delta", "{}")), api.client().events("/chat/runs/r/events", 3).toList())
            assertEquals("3", api.requests.single().getHeader("Last-Event-ID"))
            assertEquals("Bearer token", api.requests.single().getHeader("Authorization"))
            assertEquals(404, runCatching { api.client().events("/chat/runs/r/events", null).toList() }.exceptionOrNull().let { (it as AppException).error.httpStatus })
        }
    }
}
