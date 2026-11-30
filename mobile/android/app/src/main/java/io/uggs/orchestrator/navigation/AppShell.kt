package io.uggs.orchestrator.navigation

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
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
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.VerticalDivider
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteScaffold
import androidx.compose.material3.adaptive.navigationsuite.NavigationSuiteType
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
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
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.domain.canSpawn
import io.uggs.orchestrator.feature.approvals.ApprovalSheetEntry
import io.uggs.orchestrator.feature.conversation.ConversationEntry
import io.uggs.orchestrator.feature.hosts.HostsEntry
import io.uggs.orchestrator.feature.inbox.InboxEntry
import io.uggs.orchestrator.feature.quotas.QuotasEntry
import io.uggs.orchestrator.feature.search.SearchEntry
import io.uggs.orchestrator.feature.settings.SettingsEntry
import io.uggs.orchestrator.feature.start.StartSheetEntry
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.LinkBannerState
import io.uggs.orchestrator.ui.components.LocalShellChrome
import io.uggs.orchestrator.ui.components.ShellChrome
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.cappedSp
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import kotlinx.serialization.json.Json

/**
 * The paired app (PLAN §1.2, §1.7): the permitted bottom destinations in a `NavigationSuiteScaffold` (bar
 * below 600 dp, rail from 600 dp; hidden with a single destination and on phone detail screens), one
 * type-safe NavHost, the shell sheets, and the Inbox list pane beside the NavHost at ≥ 840 dp.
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
    settingsAttention: Boolean,
    onRetry: () -> Unit,
    link: DeepLink?,
    onLinkHandled: () -> Unit,
) {
    // A capability change rebuilds the graph: the start destination must stay a permitted one.
    androidx.compose.runtime.key(destinations) {
        ShellContent(app, session, me, destinations, badges, banner, settingsAttention, onRetry, link, onLinkHandled)
    }
}

private val sheetJson = Json { ignoreUnknownKeys = true }
private val SheetSaver = Saver<ShellSheet?, String>(
    save = { sheet -> sheet?.let { sheetJson.encodeToString(ShellSheet.serializer(), it) } ?: "" },
    restore = { raw -> raw.takeIf { it.isNotEmpty() }?.let { runCatching { sheetJson.decodeFromString(ShellSheet.serializer(), it) }.getOrNull() } },
)

@Composable
private fun ShellContent(
    app: AppGraph,
    session: SessionGraph,
    me: Me,
    destinations: List<Destination>,
    badges: Map<Destination, NavBadge>,
    banner: LinkBannerState?,
    settingsAttention: Boolean,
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

    val entry by nav.currentBackStackEntryAsState()
    val destination = entry?.destination
    val current = destination?.let(::destinationOfNav)
    val detail = destination?.let(::isDetailNav) ?: false
    val layoutType = when {
        destinations.size <= 1 -> NavigationSuiteType.None
        !windowClass.hasRail && detail -> NavigationSuiteType.None
        windowClass.hasRail -> NavigationSuiteType.NavigationRail
        else -> NavigationSuiteType.NavigationBar
    }
    val animations = rememberAnimationsEnabled()
    val chrome = ShellChrome(banner, onRetry, onSettings = navigator::openSettings, userInitial = me.name?.takeIf { it.isNotBlank() }?.take(1), settingsAttention = settingsAttention)
    val canStart = canSpawn(me.capabilities.toSet())
    val inboxPane = windowClass.twoPane && destination != null && (destination.hasRoute<InboxRoute>() || destination.hasRoute<ConversationRoute>())
    val openKey = entry?.takeIf { it.destination.hasRoute<ConversationRoute>() }?.toRoute<ConversationRoute>()?.key
    val activityOwner = LocalActivity.current as? ComponentActivity
    // The open conversation is "visible" for notifications while resumed (AN5, push/VisibleConversation.kt).
    io.uggs.orchestrator.push.ReportVisibleConversation(session, openKey)

    CompositionLocalProvider(LocalShellChrome provides chrome) {
        NavigationSuiteScaffold(
            navigationSuiteItems = {
                destinations.forEach { target ->
                    val badge = badges[target] ?: NavBadge.None
                    item(
                        selected = current == target,
                        onClick = { navigator.openTopLevel(target) },
                        icon = { NavIcon(target, badge) },
                        // One line at every font scale: "Kontingente" broke mid-word at 2.0x. The label grows up to 1.3x.
                        label = { Text(stringResource(target.label), maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis, fontSize = cappedSp(NAV_LABEL_SP)) },
                        modifier = Modifier.testTag("nav-${target.name.lowercase()}"),
                    )
                }
            },
            layoutType = layoutType,
            containerColor = MaterialTheme.colorScheme.surface,
        ) {
            BoxWithConstraints(Modifier.fillMaxSize()) {
            val listWidth = listPaneWidth(maxWidth)
            Row(Modifier.fillMaxSize()) {
                if (inboxPane && activityOwner != null) {
                    // The list pane lives outside the NavHost so it keeps its state while the detail changes;
                    // it uses the activity's ViewModelStore, like the Inbox entry does on phones (see InboxScope).
                    Box(Modifier.width(listWidth).fillMaxHeight().testTag("pane-list")) {
                        InboxScope { InboxEntry(session, navigator, openKey, canStart) }
                    }
                    VerticalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
                Box(Modifier.weight(1f).fillMaxHeight().testTag(if (inboxPane) "pane-detail" else "pane-main")) {
                    NavHost(
                        nav,
                        startDestination = destinations.firstOrNull()?.route ?: NotAvailableRoute(NO_DESTINATIONS),
                        enterTransition = { if (!animations) EnterTransition.None else enter(forward = true, windowClass.hasRail) },
                        exitTransition = { if (!animations) ExitTransition.None else exit(forward = true, windowClass.hasRail) },
                        popEnterTransition = { if (!animations) EnterTransition.None else enter(forward = false, windowClass.hasRail) },
                        popExitTransition = { if (!animations) ExitTransition.None else exit(forward = false, windowClass.hasRail) },
                    ) {
                        composable<InboxRoute> {
                            Gate(InboxRoute, navigator) {
                                if (windowClass.twoPane) ConversationPlaceholder()
                                else InboxScope { InboxEntry(session, navigator, null, canStart) }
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
                        composable<NotAvailableRoute> { back ->
                            val route = back.toRoute<NotAvailableRoute>()
                            if (route.reason == NO_DESTINATIONS) NoDestinationsScreen()
                            else NotAvailableScreen(onHome = navigator::openHome, onBack = navigator::back)
                        }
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
 * The Inbox entry is composed in two places (the InboxRoute on phones, the list pane at ≥ 840 dp); both use
 * the activity's ViewModelStore so rotating or resizing keeps one Inbox view model.
 */
@Composable
private fun InboxScope(content: @Composable () -> Unit) {
    val activity = LocalActivity.current as? ComponentActivity
    if (activity == null) content() else CompositionLocalProvider(LocalViewModelStoreOwner provides activity, content = content)
}

/** Shows [content] only when the route is permitted now (capabilities can shrink while a screen is open). */
@Composable
private fun Gate(route: Any, navigator: ShellNavigator, content: @Composable () -> Unit) {
    if (navigator.allowed(route)) content() else NotAvailableScreen(onHome = navigator::openHome, onBack = navigator::back)
}

@Composable
private fun NavIcon(target: Destination, badge: NavBadge) {
    val icon = when (target) { Destination.Inbox -> AppIcons.Inbox; Destination.Quotas -> AppIcons.Quotas; Destination.Hosts -> AppIcons.Hosts }
    when (badge) {
        NavBadge.None -> Icon(icon, null)
        is NavBadge.Count -> {
            val colors = badge.tone.colors()
            val text = if (badge.count > 99) "99+" else badge.count.toString()
            BadgedBox(badge = {
                // The count grows with the font only up to 1.3x so it never covers the icon; TalkBack reads the number.
                Badge(Modifier.testTag("nav-badge-count").semantics { contentDescription = badge.count.toString() }, containerColor = if (badge.tone == StatusTone.Error) MaterialTheme.colorScheme.error else colors.foreground,
                    contentColor = if (badge.tone == StatusTone.Error) MaterialTheme.colorScheme.onError else MaterialTheme.colorScheme.surface) { Text(text, fontSize = cappedSp(NAV_BADGE_SP), lineHeight = cappedSp(NAV_BADGE_LINE_SP), maxLines = 1, softWrap = false) }
            }) { Icon(icon, null) }
        }
        is NavBadge.Dot -> {
            val colors = badge.tone.colors()
            // Hue is not the only cue: a problem (Error) is a larger badge with "!", a warning a small dot.
            val error = badge.tone == StatusTone.Error
            val description = stringResource(if (error) R.string.nav_badge_attention else R.string.nav_badge_warning)
            BadgedBox(badge = {
                Badge(
                    Modifier.testTag("nav-badge-dot:${badge.tone.name.lowercase()}").semantics { contentDescription = description },
                    containerColor = if (error) MaterialTheme.colorScheme.error else colors.foreground,
                    contentColor = if (error) MaterialTheme.colorScheme.onError else MaterialTheme.colorScheme.surface,
                ) { if (error) Text("!", fontSize = cappedSp(NAV_BADGE_SP), lineHeight = cappedSp(NAV_BADGE_LINE_SP), fontWeight = FontWeight.Bold, maxLines = 1) }
            }) { Icon(icon, null) }
        }
    }
}

private const val NAV_LABEL_SP = 12f
private const val NAV_BADGE_SP = 12f
/** The line height grows with the cap too; uncapped it made the badge taller than the icon at 2.0x. */
private const val NAV_BADGE_LINE_SP = 14f

private val Destination.label: Int get() = when (this) {
    Destination.Inbox -> R.string.nav_inbox
    Destination.Quotas -> R.string.nav_quotas
    Destination.Hosts -> R.string.nav_hosts
}

private fun destinationOfNav(destination: NavDestination): Destination? = when {
    destination.hasRoute<InboxRoute>() || destination.hasRoute<ConversationRoute>() || destination.hasRoute<SearchRoute>() -> Destination.Inbox
    destination.hasRoute<QuotasRoute>() -> Destination.Quotas
    destination.hasRoute<HostsRoute>() -> Destination.Hosts
    else -> null
}

private fun isDetailNav(destination: NavDestination): Boolean =
    destination.hasRoute<ConversationRoute>() || destination.hasRoute<SearchRoute>() || destination.hasRoute<SettingsRoute>() || destination.hasRoute<NotAvailableRoute>()

private fun isTopLevelNav(destination: NavDestination): Boolean =
    destination.hasRoute<InboxRoute>() || destination.hasRoute<QuotasRoute>() || destination.hasRoute<HostsRoute>()

/*
 * Transitions (PLAN §1.7): fade-through between tabs; shared-axis X for list → detail. In a two-pane window
 * the Inbox ↔ conversation change happens inside the detail pane and only cross-fades.
 */
private fun AnimatedContentTransitionScope<NavBackStackEntry>.isTabSwitch(): Boolean =
    isTopLevelNav(initialState.destination) && isTopLevelNav(targetState.destination)

private fun AnimatedContentTransitionScope<NavBackStackEntry>.enter(forward: Boolean, wide: Boolean): EnterTransition = when {
    isTabSwitch() -> fadeIn(tween(Motion.FADE_THROUGH_MS, delayMillis = Motion.FADE_THROUGH_MS / 3)) + scaleIn(tween(Motion.FADE_THROUGH_MS, delayMillis = Motion.FADE_THROUGH_MS / 3), initialScale = 0.96f)
    wide && sameInboxFamily() -> fadeIn(tween(Motion.CROSSFADE_MS))
    else -> slideInHorizontally(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedDecelerate)) { w -> if (forward) w / 10 else -w / 10 } +
        fadeIn(tween(Motion.SHARED_AXIS_MS / 2, delayMillis = Motion.SHARED_AXIS_MS / 5))
}

private fun AnimatedContentTransitionScope<NavBackStackEntry>.exit(forward: Boolean, wide: Boolean): ExitTransition = when {
    isTabSwitch() -> fadeOut(tween(Motion.FADE_THROUGH_MS / 3))
    wide && sameInboxFamily() -> fadeOut(tween(Motion.CROSSFADE_MS))
    else -> slideOutHorizontally(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedAccelerate)) { w -> if (forward) -w / 10 else w / 10 } +
        fadeOut(tween(Motion.SHARED_AXIS_MS / 2))
}

private fun AnimatedContentTransitionScope<NavBackStackEntry>.sameInboxFamily(): Boolean {
    fun inbox(d: NavDestination) = d.hasRoute<InboxRoute>() || d.hasRoute<ConversationRoute>()
    return inbox(initialState.destination) && inbox(targetState.destination)
}

private const val NO_DESTINATIONS = "no_destinations"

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

    /** A bottom destination: one back stack per tab, restored when the tab is selected again. */
    fun openTopLevel(destination: Destination) = topLevel(destination.route, restore = true)

    private fun topLevel(route: Any, restore: Boolean) = go(route) {
        popUpTo(nav.graph.findStartDestination().id) { saveState = true }
        launchSingleTop = true
        restoreState = restore
    }

    /** The first permitted destination ("Go to the start screen"). */
    fun openHome() {
        val start = Destination.allowed(me()).firstOrNull() ?: return
        topLevel(start.route, restore = false)
    }

    fun open(link: DeepLink) = when (link) {
        is DeepLink.Sheet -> open(link.sheet)
        is DeepLink.Route -> when (val route = link.route) {
            InboxRoute -> openInbox()
            is ConversationRoute -> openConversation(route.key)
            is QuotasRoute -> openQuotas(route.engine, route.account)
            is HostsRoute -> route.host?.let(::openHost) ?: openHosts()
            is SearchRoute -> openSearch(route.query)
            SettingsRoute -> openSettings()
            else -> go(route)
        }
    }

    private fun open(sheet: ShellSheet) {
        if (sheetAllowed(sheet, me())) setSheet(sheet) else nav.navigate(NotAvailableRoute("capability")) { launchSingleTop = true }
    }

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
    override fun openHost(id: String) = go(HostsRoute(id))
    override fun openSettings() = go(SettingsRoute)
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
