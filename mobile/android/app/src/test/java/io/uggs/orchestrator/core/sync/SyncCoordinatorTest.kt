package io.uggs.orchestrator.core.sync

import io.uggs.orchestrator.core.live.Invalidation
import io.uggs.orchestrator.core.live.LiveEvent
import io.uggs.orchestrator.core.live.LiveScopes
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Collections

@OptIn(ExperimentalCoroutinesApi::class)
class SyncCoordinatorTest {
    private val calls = Collections.synchronizedList(mutableListOf<Pair<String, SyncTrigger>>())
    private fun recording(scope: String, block: suspend () -> Unit = {}) = ScopeHandler { calls += scope to it; block() }

    private fun handlers(extra: Map<String, List<ScopeHandler>> = emptyMap()) = LiveScopes.ALL.associateWith { listOf(recording(it)) } + extra

    @Test fun aChangedScopeRefreshesOnlyItsHandlersWithTheHints() = runTest {
        val sync = SyncCoordinator(backgroundScope, handlers(), { 0L })
        sync.onEvent(LiveEvent.Invalidated(Invalidation(LiveScopes.AGENTS, setOf("s1"), null, null)))
        runCurrent()
        assertEquals(listOf(LiveScopes.AGENTS to SyncTrigger(SyncReason.Live, setOf("s1"), null)), calls)
    }

    @Test fun helloWithResyncRefreshesEveryScopeMeFirst() = runTest {
        val meDone = CompletableDeferred<Unit>()
        val sync = SyncCoordinator(backgroundScope, handlers(mapOf(LiveScopes.ME to listOf(recording(LiveScopes.ME) { meDone.await() }))), { 0L })
        sync.onEvent(LiveEvent.Connected(resync = true, downForMs = null))
        runCurrent()
        assertEquals(listOf(LiveScopes.ME), calls.map { it.first })
        meDone.complete(Unit)
        runCurrent()
        assertEquals(LiveScopes.ALL.toSet(), calls.map { it.first }.toSet())
        assertTrue(calls.all { it.second.reason == SyncReason.Resync })
    }

    @Test fun aReconnectWithoutResyncReloadsOnlyAfterALongGap() = runTest {
        val sync = SyncCoordinator(backgroundScope, handlers(), { 0L })
        sync.onEvent(LiveEvent.Connected(resync = false, downForMs = 5_000))
        runCurrent()
        assertTrue(calls.isEmpty())
        sync.onEvent(LiveEvent.Connected(resync = false, downForMs = 61_000))
        runCurrent()
        assertEquals(LiveScopes.ALL.size, calls.size)
        calls.clear()
        sync.onEvent(LiveEvent.Connected(resync = false, downForMs = null))
        runCurrent()
        assertEquals(LiveScopes.ALL.size, calls.size)
    }

    @Test fun oneFailingScopeNeverCancelsAnother() = runTest {
        val failing = ScopeHandler { throw IllegalStateException("boom") }
        val sync = SyncCoordinator(backgroundScope, handlers(mapOf(LiveScopes.HOSTS to listOf(failing))), { 42L })
        sync.refreshAll()
        assertEquals(LiveScopes.ALL.toSet() - LiveScopes.HOSTS, calls.map { it.first }.toSet())
        assertEquals(1, sync.status.value[LiveScopes.HOSTS]!!.failures)
        assertEquals(0, sync.status.value[LiveScopes.AGENTS]!!.failures)
        assertEquals(42L, sync.status.value[LiveScopes.AGENTS]!!.lastRunAt)
    }

    @Test fun backstopsRunOnlyWhileVisible() = runTest {
        val sync = SyncCoordinator(backgroundScope, handlers(), { 0L })
        sync.setVisible(LiveScopes.HOSTS, true)
        sync.setVisible(LiveScopes.HOSTS, true)
        advanceTimeBy(60_001)
        runCurrent()
        assertEquals(listOf(LiveScopes.HOSTS to SyncTrigger(SyncReason.Backstop)), calls)
        sync.setVisible(LiveScopes.HOSTS, false)
        advanceTimeBy(300_000)
        runCurrent()
        assertEquals(1, calls.size)
        sync.setVisible(LiveScopes.AGENTS, true) // no backstop for agents: no polling
        advanceTimeBy(600_000)
        runCurrent()
        assertEquals(1, calls.size)
    }

    @Test fun quotasBackstopIsFiveMinutes() = runTest {
        val sync = SyncCoordinator(backgroundScope, handlers(), { 0L })
        sync.setVisible(LiveScopes.QUOTAS, true)
        advanceTimeBy(299_000); runCurrent()
        assertTrue(calls.isEmpty())
        advanceTimeBy(2_000); runCurrent()
        assertEquals(listOf(LiveScopes.QUOTAS), calls.map { it.first })
        sync.close()
    }

    @Test fun attachConsumesTheLiveEvents() = runTest {
        val events = MutableSharedFlow<LiveEvent>()
        val sync = SyncCoordinator(backgroundScope, handlers(), { 0L })
        sync.attach(events)
        runCurrent()
        events.emit(LiveEvent.Invalidated(Invalidation(LiveScopes.ROOMS, null, setOf("r1"), null)))
        runCurrent()
        assertEquals(listOf(LiveScopes.ROOMS to SyncTrigger(SyncReason.Live, null, setOf("r1"))), calls)
        sync.close()
    }
}
