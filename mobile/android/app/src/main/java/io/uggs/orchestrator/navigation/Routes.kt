package io.uggs.orchestrator.navigation

import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.data.outbox.ConversationKeys
import io.uggs.orchestrator.domain.canSpawn
import kotlinx.serialization.Serializable

/*
 * Type-safe Navigation-Compose routes (navigation/): the single source of truth for what is on
 * screen. A two-pane window shows the route's argument in its detail pane; it never keeps a second
 * selection of its own. Ids travel as strings (host ids too), so every route survives process death.
 */

/** Overview, the start page: what needs me, how much usage is left, who is working. */
@Serializable data object OverviewRoute

/** Agents: every agent and room in one list. */
@Serializable data object InboxRoute

/** Accounts, optionally scrolled to [engine] and with the detail sheet of [account] open (deep links from pushes). */
@Serializable data class QuotasRoute(val engine: String? = null, val account: String? = null)

/** The list of hosts, or with [host] (server id) the page of one: its own page on phones, the right pane at ≥ 840 dp. */
@Serializable data class HostsRoute(val host: String? = null)

@Serializable data object SettingsRoute

/** Search through every chat and message; an empty [query] shows Recent (the history the Agents list no longer holds). */
@Serializable data class SearchRoute(val query: String = "")

/** A conversation: [key] is an agent session id or `room:<id>` (the outbox conversation key). */
@Serializable data class ConversationRoute(val key: String)

/** A route the device may not open (missing capability or an unknown link). */
@Serializable data class NotAvailableRoute(val reason: String = "")

/**
 * Sheets the shell shows above any screen (one decision UI each). They are not
 * back-stack destinations, but they are serialisable state of the shell and reachable by deep link.
 */
@Serializable
sealed interface ShellSheet {
    @Serializable data class Approval(val id: Long) : ShellSheet
    @Serializable data class Start(val host: String? = null) : ShellSheet
}

/** The bottom destinations, in the order and with the names of the console's navigation. */
enum class Destination { Overview, Inbox, Quotas, Hosts, Settings;

    val route: Any get() = when (this) {
        Overview -> OverviewRoute
        Inbox -> InboxRoute
        Quotas -> QuotasRoute()
        Hosts -> HostsRoute()
        Settings -> SettingsRoute
    }

    /** Capability gating: a destination whose capability is missing is not registered. Overview shows what is left of it. */
    fun allowed(me: Me): Boolean = when (this) {
        Overview, Settings -> true
        Inbox -> me.can(Capability.PORTAL_READ) || me.can(Capability.MESSAGING_READ)
        Quotas -> me.canAll(Capability.ADMIN_READ, Capability.AUTH_READ_METADATA)
        Hosts -> me.can(Capability.ADMIN_READ)
    }

    companion object {
        fun allowed(me: Me): List<Destination> = entries.filter { it.allowed(me) }
    }
}

/** Whether [route] may be opened with [me]'s capabilities; otherwise the shell shows "Not available". */
fun routeAllowed(route: Any, me: Me): Boolean = when (route) {
    OverviewRoute -> true
    InboxRoute -> Destination.Inbox.allowed(me)
    is QuotasRoute -> Destination.Quotas.allowed(me)
    is HostsRoute -> Destination.Hosts.allowed(me)
    SettingsRoute, is NotAvailableRoute -> true
    is SearchRoute -> me.can(Capability.PORTAL_READ) || me.can(Capability.MESSAGING_READ)
    is ConversationRoute -> if (ConversationKeys.isRoom(route.key)) me.can(Capability.MESSAGING_READ) else me.can(Capability.PORTAL_READ)
    else -> false
}

fun sheetAllowed(sheet: ShellSheet, me: Me): Boolean = when (sheet) {
    is ShellSheet.Approval -> me.can(Capability.HOSTS_ACCESS)
    is ShellSheet.Start -> canSpawn(me.capabilities.toSet())
}

/** The destination a route belongs to (its tab stays selected). Not available belongs to none. */
fun destinationOf(route: Any?): Destination? = when (route) {
    OverviewRoute -> Destination.Overview
    InboxRoute, is ConversationRoute, is SearchRoute -> Destination.Inbox
    is QuotasRoute -> Destination.Quotas
    is HostsRoute -> Destination.Hosts
    SettingsRoute -> Destination.Settings
    else -> null
}

/** Detail routes cover the whole window on phones (no bottom bar; shared-axis X transition). */
fun isDetailRoute(route: Any?): Boolean = route is ConversationRoute || route is SearchRoute || route is NotAvailableRoute
