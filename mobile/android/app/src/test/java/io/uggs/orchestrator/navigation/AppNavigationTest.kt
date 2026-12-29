package io.uggs.orchestrator.navigation

import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.domain.timeline.ConversationKey
import io.uggs.orchestrator.ui.components.WindowClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** Rewritten from 0.x `AppNavigationTest` (5 cases) for the destinations of the console. */
class AppNavigationTest {
    private fun me(vararg capabilities: String) = Me(capabilities = capabilities.toList(), companionApi = 2)
    private val operator = me(
        Capability.ADMIN_READ, Capability.AUTH_READ_METADATA, Capability.PORTAL_READ, Capability.PORTAL_MANAGE, Capability.PORTAL_TRANSCRIPT,
        Capability.MESSAGING_READ, Capability.MESSAGING_MANAGE, Capability.MESSAGING_CONTENT, Capability.HOSTS_ACCESS, Capability.FEEDBACK,
    )

    @Test fun chatLinksRoundTripDirectAndRoomKeysInThe0xFormat() {
        val direct = ConversationKey.Direct("3f1c2d4e-0000-4000-8000-123456789abc")
        val room = ConversationKey.Room("room/with space+plus:colon")
        assertEquals("orchestrator://chat/" + direct.agentId, DeepLinks.chat(direct.storageKey))
        for (key in listOf(direct, room)) {
            val link = DeepLinks.chat(key.storageKey)
            val segment = link.removePrefix("orchestrator://chat/")
            assertFalse("no raw slash or colon in $segment", segment.contains('/') || segment.contains(':'))
            val route = (DeepLinks.parse(link) as DeepLink.Route).route as ConversationRoute
            assertEquals(key, ConversationKey.fromStorageKey(route.key))
        }
    }

    @Test fun deepLinksOpenEveryRegisteredRouteAndRejectEverythingElse() {
        assertEquals(DeepLink.Route(ConversationRoute("abc")), DeepLinks.parse("orchestrator://chat/abc"))
        assertEquals(DeepLink.Sheet(ShellSheet.Approval(42)), DeepLinks.parse(DeepLinks.approval(42)))
        assertEquals(DeepLink.Route(QuotasRoute("claude", "acc 1")), DeepLinks.parse(DeepLinks.quotas("claude", "acc 1")))
        assertEquals(DeepLink.Route(QuotasRoute()), DeepLinks.parse("orchestrator://quotas"))
        assertEquals(DeepLink.Route(HostsRoute("17")), DeepLinks.parse(DeepLinks.hosts("17")))
        assertEquals(DeepLink.Route(InboxRoute), DeepLinks.parse("orchestrator://inbox"))
        assertEquals(DeepLink.Route(SettingsRoute), DeepLinks.parse("orchestrator://settings"))
        assertEquals(DeepLink.Route(SearchRoute("a&b c")), DeepLinks.parse(DeepLinks.search("a&b c")))
        assertEquals(DeepLink.Sheet(ShellSheet.Start("web01")), DeepLinks.parse("orchestrator://start?host=web01"))
        assertEquals(DeepLink.Sheet(ShellSheet.Start(null)), DeepLinks.parse("orchestrator://start"))
        listOf(
            null, "orchestrator://chat/", "orchestrator://chat/a/b", "orchestrator://chat/room:", "https://chat/abc",
            "orchestrator://approval/0", "orchestrator://approval/x", "orchestrator://quotas/a/b/c", "orchestrator://tools",
            // 0.x notification identities share the scheme but not the host.
            "orchestrator://notification/scope/agent/abc",
        ).forEach { assertNull(it, DeepLinks.parse(it)) }
        assertTrue("every link host is registered", DeepLinks.HOSTS.containsAll(listOf("chat", "approval", "quotas", "hosts", "inbox", "settings", "search", "start")))
    }

    @Test fun irisChatHasLinksOfItsOwnAndAPlaceInTheMiddle() {
        assertEquals(DeepLink.Route(ChatRoute()), DeepLinks.parse("orchestrator://iris"))
        assertEquals(DeepLink.Route(ChatConversationRoute("3f1c")), DeepLinks.parse(DeepLinks.iris("3f1c")))
        assertNull(DeepLinks.parse("orchestrator://iris/a/b"))
        val chatting = operator.copy(capabilities = operator.capabilities + Capability.CHAT, chatProtocol = 1, chat = true)
        val all = Destination.allowed(chatting)
        assertEquals(listOf(Destination.Overview, Destination.Inbox, Destination.Chat, Destination.Quotas, Destination.Hosts, Destination.Settings), all)
        assertEquals("the bar holds five, Settings is the gear on Overview", all - Destination.Settings, Destination.inBar(all))
        assertEquals("with room it stays", Destination.allowed(operator), Destination.inBar(Destination.allowed(operator)))
        for (without in listOf(chatting.copy(chat = false), chatting.copy(chatProtocol = 0), chatting.copy(capabilities = operator.capabilities))) {
            assertFalse(Destination.Chat in Destination.allowed(without))
            for (route in listOf(ChatRoute(), ChatConversationRoute("a"), ChatProjectRoute("a"), ChatTasksRoute, ChatSettingsRoute, ChatDocumentRoute("a", "b"))) assertFalse(routeAllowed(route, without))
        }
    }

    @Test fun destinationsFollowTheCapabilities() {
        assertEquals("the console's order", listOf(Destination.Overview, Destination.Inbox, Destination.Quotas, Destination.Hosts, Destination.Settings), Destination.allowed(operator))
        // Overview and Settings are always there; what this device may not read has no place between them.
        fun between(me: Me) = Destination.allowed(me).also { assertEquals(Destination.Overview, it.first()); assertEquals(Destination.Settings, it.last()) }.drop(1).dropLast(1)
        assertEquals(listOf(Destination.Inbox), between(me(Capability.PORTAL_READ)))
        assertEquals(listOf(Destination.Inbox), between(me(Capability.MESSAGING_READ)))
        assertEquals("access requests stand on Overview", emptyList<Destination>(), between(me(Capability.HOSTS_ACCESS)))
        assertEquals(listOf(Destination.Hosts), between(me(Capability.ADMIN_READ)))
        assertEquals(listOf(Destination.Quotas, Destination.Hosts), between(me(Capability.ADMIN_READ, Capability.AUTH_READ_METADATA)))
        assertEquals(emptyList<Destination>(), between(me(Capability.FEEDBACK)))
    }

    @Test fun routesAndSheetsTheDeviceMayNotOpenAreRefused() {
        val reader = me(Capability.PORTAL_READ)
        assertTrue(routeAllowed(ConversationRoute("agent"), reader))
        assertFalse(routeAllowed(ConversationRoute("room:r1"), reader))
        assertTrue(routeAllowed(ConversationRoute("room:r1"), me(Capability.MESSAGING_READ)))
        assertFalse(routeAllowed(QuotasRoute(), reader))
        assertFalse(routeAllowed(HostsRoute("1"), reader))
        assertTrue(routeAllowed(SettingsRoute, me()))
        assertTrue(routeAllowed(SearchRoute(), reader))
        assertFalse(routeAllowed(SearchRoute(), me(Capability.HOSTS_ACCESS)))
        assertFalse(sheetAllowed(ShellSheet.Approval(1), reader))
        assertTrue(sheetAllowed(ShellSheet.Approval(1), me(Capability.HOSTS_ACCESS)))
        assertFalse(sheetAllowed(ShellSheet.Start(), reader))
        assertTrue(sheetAllowed(ShellSheet.Start("h"), operator))
        assertFalse(routeAllowed("not a route", operator))
    }

    @Test fun windowClassesSwitchAt600And840dp() {
        assertEquals(WindowClass.Compact, WindowClass.of(599f))
        assertEquals(WindowClass.Medium, WindowClass.of(600f))
        assertEquals(WindowClass.Medium, WindowClass.of(839f))
        assertEquals(WindowClass.Expanded, WindowClass.of(840f))
        assertFalse(WindowClass.Compact.hasRail); assertTrue(WindowClass.Medium.hasRail); assertFalse(WindowClass.Medium.twoPane); assertTrue(WindowClass.Expanded.twoPane)
        assertEquals(340f, listPaneWidth(androidx.compose.ui.unit.Dp(900f)).value, 0f)
        assertEquals(400f, listPaneWidth(androidx.compose.ui.unit.Dp(1200f)).value, 0f)
        assertEquals(420f, listPaneWidth(androidx.compose.ui.unit.Dp(2000f)).value, 0f)
        assertTrue(isDetailRoute(ConversationRoute("a"))); assertTrue(isDetailRoute(SearchRoute()))
        Destination.entries.forEach { assertFalse(it.name, isDetailRoute(it.route)); assertEquals(it, destinationOf(it.route)) }
        assertEquals(Destination.Inbox, destinationOf(SearchRoute())); assertNull(destinationOf(NotAvailableRoute()))
    }
}
