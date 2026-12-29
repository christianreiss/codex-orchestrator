package io.uggs.orchestrator.navigation

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.LocalActivity
import androidx.compose.animation.AnimatedContentTransitionScope
import androidx.compose.animation.EnterTransition
import androidx.compose.animation.ExitTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.isImeVisible
import androidx.compose.foundation.layout.width
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.VerticalDivider
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.core.net.toUri
import androidx.lifecycle.viewmodel.compose.LocalViewModelStoreOwner
import androidx.navigation.NavBackStackEntry
import androidx.navigation.NavDestination
import androidx.navigation.NavDestination.Companion.hasRoute
import androidx.navigation.NavGraph.Companion.findStartDestination
import androidx.navigation.NavHostController
import androidx.navigation.NavOptionsBuilder
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.toRoute
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.ui.ChatDocumentEntry
import io.uggs.orchestrator.chat.ui.ChatEntry
import io.uggs.orchestrator.chat.ui.ChatFileEntry
import io.uggs.orchestrator.chat.ui.ChatListEntry
import io.uggs.orchestrator.chat.ui.ChatProjectEntry
import io.uggs.orchestrator.chat.ui.ChatSettingsEntry
import io.uggs.orchestrator.chat.ui.ChatTasksEntry
import io.uggs.orchestrator.chat.ui.LocalChatListOwner
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.domain.canSpawn
import io.uggs.orchestrator.feature.approvals.ApprovalSheetEntry
import io.uggs.orchestrator.feature.conversation.ConversationEntry
import io.uggs.orchestrator.feature.hosts.HostsEntry
import io.uggs.orchestrator.feature.inbox.InboxEntry
import io.uggs.orchestrator.feature.inbox.ListFilter
import io.uggs.orchestrator.feature.inbox.ListFilterSaver
import io.uggs.orchestrator.feature.overview.OverviewEntry
import io.uggs.orchestrator.feature.quotas.QuotasEntry
import io.uggs.orchestrator.feature.search.SearchEntry
import io.uggs.orchestrator.feature.settings.SettingsEntry
import io.uggs.orchestrator.feature.start.StartSheetEntry
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.LinkBannerState
import io.uggs.orchestrator.ui.components.LocalShellChrome
import io.uggs.orchestrator.ui.components.ShellChrome
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json

/**
 * The paired app: the permitted destinations in the [ShellFrame] (bar below 600 dp, rail from 600 dp; hidden on phone
 * detail screens), one type-safe NavHost that starts on Overview, the shell sheets, and the agents list beside the NavHost
 * at ≥ 840 dp.
 *
 * [link] is a pending deep link (from the launching intent or a notification); [onLinkHandled] clears it.
 */
@Composable
fun AppShell(
    app: AppGraph,
    session: SessionGraph,
    me: Me,
    destinations: List<Destination>,
    badges: Map<Destination, NavBadge>,
    banner: LinkBannerState?,
    onRetry: () -> Unit,
    link: DeepLink?,
    onLinkHandled: () -> Unit,
) {
    // A capability change rebuilds the graph: the start destination must stay a permitted one.
    androidx.compose.runtime.key(destinations) {
        ShellContent(app, session, me, destinations, badges, banner, onRetry, link, onLinkHandled)
    }
}

private val sheetJson = Json { ignoreUnknownKeys = true }
private val SheetSaver = Saver<ShellSheet?, String>(
    save = { sheet -> sheet?.let { sheetJson.encodeToString(ShellSheet.serializer(), it) } ?: "" },
    restore = { raw -> raw.takeIf { it.isNotEmpty() }?.let { runCatching { sheetJson.decodeFromString(ShellSheet.serializer(), it) }.getOrNull() } },
)

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ShellContent(
    app: AppGraph,
    session: SessionGraph,
    me: Me,
    destinations: List<Destination>,
    badges: Map<Destination, NavBadge>,
    banner: LinkBannerState?,
    onRetry: () -> Unit,
    link: DeepLink?,
    onLinkHandled: () -> Unit,
) {
    val nav = rememberNavController()
    val context = LocalContext.current
    val windowClass = Layout.windowClass
    var sheet by rememberSaveable(stateSaver = SheetSaver) { mutableStateOf<ShellSheet?>(null) }
    val currentMe by rememberUpdatedState(me)
    val twoPane by rememberUpdatedState(windowClass.twoPane)
    val navigator = remember(nav) {
        ShellNavigator(nav, context, session.connection.server, { currentMe }, { twoPane }, { sheet = it })
    }

    LaunchedEffect(link) {
        if (link != null) {
            navigator.open(link)
            onLinkHandled()
        }
    }

    // Something shared from another app opens a new conversation with it; without the chat it is let go with a word.
    val shared by app.shared.collectAsState()
    LaunchedEffect(shared) {
        val taken = shared ?: return@LaunchedEffect
        app.shared.value = null
        if (!routeAllowed(ChatRoute(), currentMe)) { Toast.makeText(context, R.string.ichat_share_off, Toast.LENGTH_LONG).show(); return@LaunchedEffect }
        navigator.openChat()
        app.scope.launch(Dispatchers.Main) { if (!taken.into(context, session)) Toast.makeText(context, R.string.ichat_share_partly, Toast.LENGTH_LONG).show() }
    }

    val entry by nav.currentBackStackEntryAsState()
    val destination = entry?.destination
    val current = destination?.let(::destinationOfNav)
    val detail = destination?.let(::isDetailNav) ?: false
    // Over the keyboard the field of a new chat stands on it, not on the bar.
    val typing = current == Destination.Chat && WindowInsets.isImeVisible
    val kind = when {
        !windowClass.hasRail && (detail || typing) -> NavigationKind.None
        windowClass.hasRail -> NavigationKind.Rail
        else -> NavigationKind.Bar
    }
    val animations = rememberAnimationsEnabled()
    val chrome = ShellChrome(banner, onRetry)
    val canStart = canSpawn(me.capabilities.toSet())
    // The agents list stands beside the chat or on a page of its own, by the width of the window; its search lives above both.
    val agentsFilter = rememberSaveable(session.connection.owner, stateSaver = ListFilterSaver) { mutableStateOf(ListFilter()) }
    val inboxPane = windowClass.twoPane && destination != null && (destination.hasRoute<InboxRoute>() || destination.hasRoute<ConversationRoute>())
    val chatPane = windowClass.twoPane && current == Destination.Chat && destination?.hasRoute<NotAvailableRoute>() == false
    val openKey = entry?.takeIf { it.destination.hasRoute<ConversationRoute>() }?.toRoute<ConversationRoute>()?.key
    val activityOwner = LocalActivity.current as? ComponentActivity
    // The open conversation is "visible" for notifications while resumed (AN5, push/VisibleConversation.kt).
    io.uggs.orchestrator.push.ReportVisibleConversation(session, openKey)

    val gear = if (windowClass.hasRail || Destination.Settings in Destination.inBar(destinations)) null else badges[Destination.Settings] is NavBadge.Alert
    CompositionLocalProvider(LocalShellChrome provides chrome, LocalSettingsGear provides gear) {
        ShellFrame(destinations, current, badges, kind, windowClass.hasRail, onOpen = navigator::openTopLevel) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
                val listWidth = listPaneWidth(maxWidth)
                Row(Modifier.fillMaxSize()) {
                    if (inboxPane && activityOwner != null) {
                        // The list pane lives outside the NavHost so it keeps its state while the detail changes;
                        // it uses the activity's ViewModelStore, like the Inbox entry does on phones (see InboxScope).
                        Box(Modifier.width(listWidth).fillMaxHeight().testTag("pane-list")) {
                            InboxScope { InboxEntry(session, navigator, openKey, canStart, agentsFilter, autoOpenFirst = true) }
                        }
                        VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    }
                    if (chatPane && activityOwner != null && routeAllowed(ChatRoute(), me)) {
                        // The conversations of Iris Chat stand beside whatever of it is open.
                        Box(Modifier.width(listWidth).fillMaxHeight().testTag("pane-list")) {
                            InboxScope {
                                val new = entry?.takeIf { it.destination.hasRoute<ChatRoute>() }?.toRoute<ChatRoute>()
                                ChatListEntry(
                                    session, navigator, conversation = entry?.takeIf { it.destination.hasRoute<ChatConversationRoute>() }?.toRoute<ChatConversationRoute>()?.id,
                                    project = new?.project ?: entry?.takeIf { it.destination.hasRoute<ChatProjectRoute>() }?.toRoute<ChatProjectRoute>()?.id, fresh = new != null && new.project == null,
                                    tasks = destination?.hasRoute<ChatTasksRoute>() == true, settings = destination?.hasRoute<ChatSettingsRoute>() == true,
                                )
                            }
                        }
                        VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                    }
                    Box(Modifier.weight(1f).fillMaxHeight().testTag(if (inboxPane || chatPane) "pane-detail" else "pane-main")) {
                        NavHost(
                            nav,
                            startDestination = OverviewRoute,
                            enterTransition = { if (!animations) EnterTransition.None else enter(forward = true, windowClass.hasRail) },
                            exitTransition = { if (!animations) ExitTransition.None else exit(forward = true, windowClass.hasRail) },
                            popEnterTransition = { if (!animations) EnterTransition.None else enter(forward = false, windowClass.hasRail) },
                            popExitTransition = { if (!animations) ExitTransition.None else exit(forward = false, windowClass.hasRail) },
                        ) {
                            // Needs you is one list with one state: Overview answers from it, Agents lists the same rows.
                            composable<OverviewRoute> { InboxScope { OverviewEntry(session, navigator) } }
                            composable<InboxRoute> {
                                Gate(InboxRoute, navigator) {
                                    if (windowClass.twoPane) ConversationPlaceholder()
                                    else InboxScope { InboxEntry(session, navigator, null, canStart, agentsFilter) }
                                }
                            }
                            composable<ConversationRoute> { back ->
                                val route = back.toRoute<ConversationRoute>()
                                Gate(route, navigator) { ConversationEntry(session, route.key, navigator, inPane = windowClass.twoPane) }
                            }
                            composable<QuotasRoute> { back ->
                                val route = back.toRoute<QuotasRoute>()
                                Gate(route, navigator) { QuotasEntry(session, route, navigator) }
                            }
                            composable<HostsRoute> { back ->
                                val route = back.toRoute<HostsRoute>()
                                Gate(route, navigator) { HostsEntry(session, route, navigator) }
                            }
                            composable<SearchRoute> { back ->
                                val route = back.toRoute<SearchRoute>()
                                Gate(route, navigator) { SearchEntry(session, route.query, navigator) }
                            }
                            composable<SettingsRoute> { SettingsEntry(app, session, navigator) }
                            composable<ChatRoute> { back ->
                                val route = back.toRoute<ChatRoute>()
                                Gate(route, navigator) { ChatPage { ChatEntry(session, null, route.project, null, navigator) } }
                            }
                            composable<ChatConversationRoute> { back ->
                                val route = back.toRoute<ChatConversationRoute>()
                                Gate(route, navigator) { ChatPage { ChatEntry(session, route.id, null, route.message, navigator) } }
                            }
                            composable<ChatProjectRoute> { back ->
                                val route = back.toRoute<ChatProjectRoute>()
                                Gate(route, navigator) { ChatPage { ChatProjectEntry(session, route.id, navigator) } }
                            }
                            composable<ChatTasksRoute> { Gate(ChatTasksRoute, navigator) { ChatPage { ChatTasksEntry(session, navigator) } } }
                            composable<ChatSettingsRoute> { Gate(ChatSettingsRoute, navigator) { ChatPage { ChatSettingsEntry(session, navigator) } } }
                            composable<ChatDocumentRoute> { back ->
                                val route = back.toRoute<ChatDocumentRoute>()
                                Gate(route, navigator) { ChatPage { ChatDocumentEntry(session, route.conversation, route.id, route.version, navigator) } }
                            }
                            composable<ChatFileRoute> { back ->
                                val route = back.toRoute<ChatFileRoute>()
                                Gate(route, navigator) { ChatFileEntry(session, route.file, navigator) }
                            }
                            composable<NotAvailableRoute> { NotAvailableScreen(onHome = navigator::openHome, onBack = navigator::back) }
                        }
                    }
                }
            }
        }

        // A sheet whose capability went away closes (checked again on every capability change). The effect
        // reads the live sheet and Me, never values captured by an older composition: a deep link can open
        // a sheet before the first composition's effects have run.
        val open = sheet?.takeIf { sheetAllowed(it, me) }
        LaunchedEffect(open, sheet) { if (sheet?.let { !sheetAllowed(it, currentMe) } == true) sheet = null }
        when (open) {
            is ShellSheet.Approval -> ApprovalSheetEntry(session, open.id, navigator) { sheet = null }
            is ShellSheet.Start -> StartSheetEntry(session, open.host, navigator) { sheet = null }
            null -> Unit
        }
    }
}

/**
 * The agents list is composed in two places (its route on phones, the list pane at ≥ 840 dp) and Overview shows what needs
 * you from the same state; all of them use the activity's ViewModelStore, so there is one view model.
 */
@Composable
private fun InboxScope(content: @Composable () -> Unit) {
    val activity = LocalActivity.current as? ComponentActivity
    if (activity == null) content() else CompositionLocalProvider(LocalViewModelStoreOwner provides activity, content = content)
}

/** The list of conversations has one view model for all pages of Iris Chat, the pane and the drawers; each page keeps its own beside it. */
@Composable
private fun ChatPage(content: @Composable () -> Unit) {
    val activity = LocalActivity.current as? ComponentActivity
    if (activity == null) content() else CompositionLocalProvider(LocalChatListOwner provides activity, content = content)
}

/** Shows [content] only when the route is permitted now (capabilities can shrink while a screen is open). */
@Composable
private fun Gate(route: Any, navigator: ShellNavigator, content: @Composable () -> Unit) {
    if (navigator.allowed(route)) content() else NotAvailableScreen(onHome = navigator::openHome, onBack = navigator::back)
}

private fun destinationOfNav(destination: NavDestination): Destination? = when {
    destination.hasRoute<OverviewRoute>() -> Destination.Overview
    destination.hasRoute<InboxRoute>() || destination.hasRoute<ConversationRoute>() || destination.hasRoute<SearchRoute>() -> Destination.Inbox
    destination.hasRoute<QuotasRoute>() -> Destination.Quotas
    destination.hasRoute<HostsRoute>() -> Destination.Hosts
    destination.hasRoute<SettingsRoute>() -> Destination.Settings
    isChatNav(destination) -> Destination.Chat
    else -> null
}

private fun isChatNav(destination: NavDestination): Boolean =
    destination.hasRoute<ChatRoute>() || destination.hasRoute<ChatConversationRoute>() || destination.hasRoute<ChatProjectRoute>() || destination.hasRoute<ChatTasksRoute>() ||
        destination.hasRoute<ChatSettingsRoute>() || destination.hasRoute<ChatDocumentRoute>() || destination.hasRoute<ChatFileRoute>()

private fun isDetailNav(destination: NavDestination): Boolean =
    (isChatNav(destination) && !destination.hasRoute<ChatRoute>()) || destination.hasRoute<ConversationRoute>() || destination.hasRoute<SearchRoute>() || destination.hasRoute<NotAvailableRoute>()

private fun isTopLevelNav(destination: NavDestination): Boolean =
    destination.hasRoute<OverviewRoute>() || destination.hasRoute<InboxRoute>() || destination.hasRoute<QuotasRoute>() ||
        destination.hasRoute<HostsRoute>() || destination.hasRoute<SettingsRoute>() || destination.hasRoute<ChatRoute>()

/** The host whose page is open; the list of hosts is the same route without one. */
private fun NavBackStackEntry.openHost(): String? = if (destination.hasRoute<HostsRoute>()) toRoute<HostsRoute>().host else null

private fun isTopLevel(entry: NavBackStackEntry): Boolean = isTopLevelNav(entry.destination) && entry.openHost() == null

/*
 * Transitions: fade-through between tabs; shared-axis X for list → detail. In a two-pane window
 * the Inbox ↔ conversation change happens inside the detail pane and only cross-fades.
 */
private fun AnimatedContentTransitionScope<NavBackStackEntry>.isTabSwitch(forward: Boolean): Boolean =
    isTopLevel(targetState) && (forward || isTopLevel(initialState))

private fun AnimatedContentTransitionScope<NavBackStackEntry>.enter(forward: Boolean, wide: Boolean): EnterTransition = when {
    isTabSwitch(forward) -> fadeIn(tween(Motion.FADE_THROUGH_MS, delayMillis = Motion.FADE_THROUGH_MS / 3)) + scaleIn(tween(Motion.FADE_THROUGH_MS, delayMillis = Motion.FADE_THROUGH_MS / 3), initialScale = 0.96f)
    wide && sameInboxFamily() -> fadeIn(tween(Motion.CROSSFADE_MS))
    else -> slideInHorizontally(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedDecelerate)) { w -> if (forward) w / 10 else -w / 10 } +
        fadeIn(tween(Motion.SHARED_AXIS_MS / 2, delayMillis = Motion.SHARED_AXIS_MS / 5))
}

private fun AnimatedContentTransitionScope<NavBackStackEntry>.exit(forward: Boolean, wide: Boolean): ExitTransition = when {
    isTabSwitch(forward) -> fadeOut(tween(Motion.FADE_THROUGH_MS / 3))
    wide && sameInboxFamily() -> fadeOut(tween(Motion.CROSSFADE_MS))
    else -> slideOutHorizontally(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedAccelerate)) { w -> if (forward) -w / 10 else w / 10 } +
        fadeOut(tween(Motion.SHARED_AXIS_MS / 2))
}

private fun AnimatedContentTransitionScope<NavBackStackEntry>.sameInboxFamily(): Boolean {
    fun inbox(d: NavDestination) = d.hasRoute<InboxRoute>() || d.hasRoute<ConversationRoute>()
    fun chat(d: NavDestination) = d.hasRoute<ChatRoute>() || d.hasRoute<ChatConversationRoute>()
    return (inbox(initialState.destination) && inbox(targetState.destination)) || (chat(initialState.destination) && chat(targetState.destination))
}

/**
 * [AppNavigator] over the NavController. Every route is checked against the current capabilities; a route
 * the device may not open goes to "Not available for this device" instead.
 */
internal class ShellNavigator(
    private val nav: NavHostController,
    private val context: Context,
    private val server: String,
    private val me: () -> Me,
    private val twoPane: () -> Boolean,
    private val setSheet: (ShellSheet?) -> Unit,
) : AppNavigator {
    fun allowed(route: Any): Boolean = routeAllowed(route, me())

    private fun go(route: Any, options: NavOptionsBuilder.() -> Unit = { launchSingleTop = true }) {
        if (allowed(route)) nav.navigate(route, options) else nav.navigate(NotAvailableRoute("capability")) { launchSingleTop = true }
    }

    /**
     * A bottom destination: one back stack per tab, restored when the tab is selected again. On a page that belongs to the
     * tab (a host, a chat beside no list) the tab leads to its list, also when the page was opened from another tab and no
     * list lies below it. Overview lies below everything, so its tab goes back to it: restoring would bring the page above
     * it right back.
     */
    fun openTopLevel(destination: Destination) {
        val here = nav.currentBackStackEntry
        val inside = here != null && isDetailNav(here.destination) && destinationOfNav(here.destination) == destination
        when {
            destination == Destination.Overview -> nav.popBackStack(OverviewRoute, inclusive = false, saveState = true)
            destination == Destination.Hosts && here?.openHost() != null -> toList(HostsRoute())
            destination == Destination.Inbox && inside && !twoPane() -> toList(InboxRoute)
            // In the chat its own entry begins a new conversation, as the pencil does.
            destination == Destination.Chat && here != null && isChatNav(here.destination) -> openChat(null)
            else -> topLevel(destination.route, restore = true)
        }
    }

    private fun toList(route: Any) {
        if (!nav.popBackStack(route, inclusive = false)) go(route) { popUpTo(nav.graph.findStartDestination().id) }
    }

    private fun topLevel(route: Any, restore: Boolean) = go(route) {
        popUpTo(nav.graph.findStartDestination().id) { saveState = true }
        launchSingleTop = true
        restoreState = restore
    }

    /** "Go to the start screen". */
    fun openHome() = openOverview()

    fun open(link: DeepLink) = when (link) {
        is DeepLink.Sheet -> open(link.sheet)
        is DeepLink.Route -> when (val route = link.route) {
            OverviewRoute -> openOverview()
            InboxRoute -> openInbox()
            is ConversationRoute -> openConversation(route.key)
            is QuotasRoute -> openQuotas(route.engine, route.account)
            is HostsRoute -> route.host?.let(::openHost) ?: openHosts()
            is SearchRoute -> openSearch(route.query)
            SettingsRoute -> openSettings()
            is ChatRoute -> openChat(route.project)
            is ChatConversationRoute -> openChatConversation(route.id, route.message)
            else -> go(route)
        }
    }

    private fun open(sheet: ShellSheet) {
        if (sheetAllowed(sheet, me())) setSheet(sheet) else nav.navigate(NotAvailableRoute("capability")) { launchSingleTop = true }
    }

    override fun openOverview() = topLevel(OverviewRoute, restore = false)
    override fun openInbox() = topLevel(InboxRoute, restore = false)

    override fun openConversation(key: String) {
        val route = ConversationRoute(key)
        val top = nav.currentBackStackEntry?.destination
        // A two-pane window replaces the open conversation; a phone pushes it above the list.
        if (top?.hasRoute<ConversationRoute>() == true && twoPane()) go(route) { popUpTo<ConversationRoute> { inclusive = true }; launchSingleTop = true }
        else go(route)
    }

    override fun openSearch(query: String) = go(SearchRoute(query))

    override fun openQuotas(engine: String?, account: String?) =
        if (engine == null && account == null) topLevel(QuotasRoute(), restore = true) else topLevel(QuotasRoute(engine, account), restore = false)

    override fun openHosts() = topLevel(HostsRoute(), restore = true)

    /** A host's page lies above whatever led to it. List and page are one route, so "single top" would replace the list. */
    override fun openHost(id: String) { if (nav.currentBackStackEntry?.openHost() != id) go(HostsRoute(id)) {} }
    override fun openSettings() = topLevel(SettingsRoute, restore = true)

    /** The page of a new conversation is the ground of the chat: everything else of it lies above. */
    override fun openChat(project: String?) = topLevel(ChatRoute(project), restore = false)

    /** One conversation at a time: the next one takes the place of the last, and Back leads to the page of a new one. */
    override fun openChatConversation(id: String, message: String?) {
        val here = nav.currentBackStackEntry
        if (here?.destination?.hasRoute<ChatConversationRoute>() == true && here.toRoute<ChatConversationRoute>().let { it.id == id && message == null }) return
        if (here == null || !isChatNav(here.destination)) topLevel(ChatRoute(), restore = false)
        go(ChatConversationRoute(id, message)) { popUpTo<ChatRoute> { inclusive = false } }
    }
    override fun openChatProject(id: String) = go(ChatProjectRoute(id)) { popUpTo<ChatRoute> { inclusive = false } }
    override fun openChatTasks() = go(ChatTasksRoute) { popUpTo<ChatRoute> { inclusive = false } }
    override fun openChatSettings() = go(ChatSettingsRoute) { popUpTo<ChatRoute> { inclusive = false } }
    override fun openChatDocument(conversation: String, id: String, version: Int?) = go(ChatDocumentRoute(conversation, id, version))
    override fun openChatFile(file: FileRef) = go(ChatFileRoute.of(file))
    override fun openApproval(id: Long) = open(ShellSheet.Approval(id))
    override fun startAgent(host: String?) = open(ShellSheet.Start(host))
    override fun closeSheet() = setSheet(null)

    override fun openConsole(path: String) {
        val target = server.trimEnd('/') + "/" + path.trimStart('/')
        try {
            context.startActivity(Intent(Intent.ACTION_VIEW, target.toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: ActivityNotFoundException) { }
    }

    override fun back() { nav.navigateUp() }
}
