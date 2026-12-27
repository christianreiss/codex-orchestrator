package io.uggs.orchestrator.feature.hosts

import io.uggs.orchestrator.core.model.AccessRequest
import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.HostDaemon
import io.uggs.orchestrator.core.model.HostStatusCode
import io.uggs.orchestrator.domain.HostGroup
import androidx.compose.runtime.saveable.SaverScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** What stands in the Hosts list, and in which order: the console's groups, the search, the filter and the two plain orders. */
class HostListTest {
    private val now = 1_800_000_000_000L
    private fun at(offset: Long) = Instant.ofEpochMilli(now + offset).toString()

    private val web = Host(id = 1, fqdn = "web01.example.org", status = HostStatusCode.Ready, engines = listOf("claude"), daemon = HostDaemon(startable = true), lastSeenAt = at(-60_000))
    private val build = Host(id = 2, fqdn = "build02.example.org", status = HostStatusCode.Busy, engines = listOf("codex", "kimi"), lastSeenAt = at(-1_000))
    private val gone = Host(id = 3, fqdn = "db01.example.org", status = HostStatusCode.Offline, daemon = HostDaemon(startable = false), lastSeenAt = at(-3_600_000))
    private val fresh = Host(id = 4, fqdn = "new01.example.org", status = HostStatusCode.Offline)
    private val all = listOf(web, build, gone, fresh)

    private fun items(hosts: List<Host> = all, filter: HostFilter = HostFilter(), request: Long? = null): List<HostListItem> {
        val requests = listOfNotNull(request?.let { AccessRequest(id = 50, hostId = it, live = true, expiresAt = at(600_000)) })
        return hostListItems(buildHostsModel(hosts, null, ApprovalsSnapshot(requests = requests), now), filter)
    }
    private fun List<HostListItem>.said() = map { when (it) { is HostListItem.Group -> "${it.group} ${it.count}"; is HostListItem.Row -> it.host.shortName } }

    @Test fun offlineStandsFirstAndWhatIsToInstallLeadsIt() {
        assertEquals(listOf("Offline 2", "new01", "db01", "Online 2", "build02", "web01"), items().said())
    }

    @Test fun theGroupOfARequestComesFirstAndTheRequestLeadsIt() {
        assertEquals(listOf("Online 2", "web01", "build02", "Offline 2", "new01", "db01"), items(request = 1).said())
    }

    @Test fun theFirstRowUnderAHeadingHasNoLineAboveIt() {
        val rows = items().filterIsInstance<HostListItem.Row>()
        assertEquals(listOf(true, false, true, false), rows.map { it.first })
        assertTrue(rows.all { it.grouped })
    }

    @Test fun offlineShowsWhatIsGoneAndNeedsYouWhatWaits() {
        // D-24: a host never installed is not offline; it stands under the heading and is found under Needs you.
        assertEquals(listOf("Offline 1", "db01"), items(filter = HostFilter(show = HostShow.Offline)).said())
        assertEquals(listOf("Online 2", "build02", "web01"), items(filter = HostFilter(show = HostShow.Online)).said())
        assertEquals(listOf("Online 1", "web01", "Offline 1", "new01"), items(filter = HostFilter(show = HostShow.NeedsYou), request = 1).said())
    }

    @Test fun theSearchFindsNamesAndEnginesInAnyOrderOfWords() {
        assertEquals(listOf("Online 1", "build02"), items(filter = HostFilter(query = " Example  BUILD ")).said())
        assertEquals(listOf("Online 1", "build02"), items(filter = HostFilter(query = "kimi")).said())
        assertTrue(items(filter = HostFilter(query = "mail")).isEmpty())
        // Search and filter hold together.
        assertTrue(items(filter = HostFilter(query = "web", show = HostShow.Offline)).isEmpty())
    }

    @Test fun byNameAndByContactThereAreNoGroups() {
        assertEquals(listOf("build02", "db01", "new01", "web01"), items(filter = HostFilter(sort = HostSort.Name), request = 1).said())
        val byContact = items(filter = HostFilter(sort = HostSort.LastContact))
        assertEquals("who never called stands last", listOf("build02", "web01", "db01", "new01"), byContact.said())
        assertFalse((byContact.first() as HostListItem.Row).grouped)
        assertTrue((byContact.first() as HostListItem.Row).first)
    }

    @Test fun rowsKeepTheirKeyWhereverTheyStand() {
        assertEquals("host:1", items(filter = HostFilter(sort = HostSort.Name)).last().key)
        assertTrue(items().any { it.key == "host:1" } && items().any { it.key == "group:${HostGroup.Online.name}" })
    }

    @Test fun theFilterIsKeptOverATurnedWindow() {
        for (filter in listOf(HostFilter("web", HostShow.Offline, HostSort.Name), HostFilter())) {
            assertEquals(filter, HostFilterSaver.restore(with(HostFilterSaver) { SaverScope { true }.save(filter) }!!))
        }
        assertEquals("a word of another version narrows nothing", HostFilter("web"), HostFilterSaver.restore(listOf("web", "Asleep", "Size")))
    }
}
