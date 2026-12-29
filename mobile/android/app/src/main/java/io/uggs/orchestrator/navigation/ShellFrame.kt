package io.uggs.orchestrator.navigation

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.displayCutout
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.union
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.ripple
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeoSize
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.BrandMark
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.cappedSp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled

/** Whether Overview shows the gear of Settings, because the bar has no room for it: null no, otherwise whether Settings needs attention. */
val LocalSettingsGear = compositionLocalOf<Boolean?> { null }

/** What the navigation shows: nothing (a detail screen on a phone), the bottom bar, or the rail. */
internal enum class NavigationKind { None, Bar, Rail }

/**
 * The frame around every screen, as on the console: navigation lies on the canvas, content on the page. A phone has the bar
 * below a white page; from 600 dp the rail stands beside one rounded panel that carries the content.
 */
@Composable
internal fun ShellFrame(
    destinations: List<Destination>,
    current: Destination?,
    badges: Map<Destination, NavBadge>,
    kind: NavigationKind,
    wide: Boolean,
    onOpen: (Destination) -> Unit,
    content: @Composable () -> Unit,
) {
    val canvas = AppTheme.status.canvas
    val page = MaterialTheme.colorScheme.surface
    val insets = WindowInsets.systemBars.union(WindowInsets.displayCutout)
    val rail = wide && kind == NavigationKind.Rail
    val bar = !wide && kind == NavigationKind.Bar
    val animate = rememberAnimationsEnabled()
    // The content has one place in the tree, whatever stands around it. What a page remembers hangs on that place: with two,
    // a turned or folded window forgot the search, the choice and the scroll position.
    Row(Modifier.fillMaxSize().background(if (wide) canvas else page)) {
        if (rail) NavigationRail(destinations, current, badges, onOpen, Modifier.windowInsetsPadding(insets.only(WindowInsetsSides.Start + WindowInsetsSides.Vertical)))
        Column(Modifier.weight(1f).fillMaxHeight()) {
            val edge = PaddingValues(start = if (rail) 0.dp else Space.s2, top = Space.s2, end = Space.s2, bottom = Space.s2)
            // Down to the window's edge as on the other sides: what lies under the gesture bar is the bottom inset each screen keeps clear.
            val sides = insets.only(WindowInsetsSides.Top + if (rail) WindowInsetsSides.End else WindowInsetsSides.Horizontal)
            Surface(
                Modifier.weight(1f).fillMaxWidth().then(when {
                    // The padding counts as consumed: a composer above the keyboard stands on it without a gap.
                    wide -> Modifier.windowInsetsPadding(sides).padding(edge).consumeWindowInsets(edge)
                    bar -> Modifier.consumeWindowInsets(insets.only(WindowInsetsSides.Bottom))
                    else -> Modifier
                }),
                shape = if (wide) AppShape.Panel else RectangleShape, color = page,
                border = if (wide) BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant) else null, content = content,
            )
            if (!wide) AnimatedVisibility(
                bar,
                enter = if (animate) expandVertically(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedDecelerate), expandFrom = Alignment.Top) + fadeIn() else androidx.compose.animation.EnterTransition.None,
                exit = if (animate) shrinkVertically(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedDecelerate), shrinkTowards = Alignment.Top) + fadeOut() else androidx.compose.animation.ExitTransition.None,
            ) {
                Column(Modifier.background(canvas)) {
                    RowDivider()
                    NavigationBar(Destination.inBar(destinations), current, badges, onOpen, Modifier.windowInsetsPadding(insets.only(WindowInsetsSides.Bottom + WindowInsetsSides.Horizontal)))
                }
            }
        }
    }
}

private val PILL_WIDTH = 56.dp
private val PILL_HEIGHT = 32.dp
private val ITEM_TOP = 8.dp
private val RAIL_ITEM = 68.dp
private val RAIL_WIDTH = 88.dp
private val RAIL_MARK = 36.dp
/** The mark with the air above and below it. */
private val RAIL_HEAD = Space.s5 + RAIL_MARK + Space.s6
/** At large text the rail makes room for its longest label, the German "Einstellungen". */
private val RAIL_WIDTH_LARGE = 104.dp

/** The bottom bar. The pill behind the icon slides to the chosen entry. */
@Composable
private fun NavigationBar(destinations: List<Destination>, current: Destination?, badges: Map<Destination, NavBadge>, onOpen: (Destination) -> Unit, modifier: Modifier) {
    val index = destinations.indexOf(current)
    val position by animateFloatAsState(index.coerceAtLeast(0).toFloat(), tween(Motion.SLIDE_MS, easing = Motion.EmphasizedDecelerate), label = "nav")
    val pill = MaterialTheme.colorScheme.primaryContainer
    BoxWithConstraints(modifier.fillMaxWidth()) {
        val label = labelSize(destinations, maxWidth / destinations.size.coerceAtLeast(1) - LABEL_AIR)
        Row(
            Modifier.fillMaxWidth().heightIn(min = 64.dp).selectableGroup().testTag("nav-bar").drawBehind {
                if (index < 0) return@drawBehind
                val slot = size.width / destinations.size
                val area = GeoSize(PILL_WIDTH.toPx(), PILL_HEIGHT.toPx())
                drawRoundRect(pill, Offset(slot * position + (slot - area.width) / 2, ITEM_TOP.toPx()), area, CornerRadius(area.height / 2))
            },
        ) {
            destinations.forEach { NavigationItem(it, it == current, badges[it] ?: NavBadge.None, label, { onOpen(it) }, Modifier.weight(1f)) }
        }
    }
}

/** The rail of a wide window, under the product's mark. A phone on its side is lower than both: the mark gives way, and the entries scroll. */
@Composable
private fun NavigationRail(destinations: List<Destination>, current: Destination?, badges: Map<Destination, NavBadge>, onOpen: (Destination) -> Unit, modifier: Modifier) {
    val index = destinations.indexOf(current)
    val position by animateFloatAsState(index.coerceAtLeast(0).toFloat(), tween(Motion.SLIDE_MS, easing = Motion.EmphasizedDecelerate), label = "nav")
    val pill = MaterialTheme.colorScheme.primaryContainer
    val width = if (Layout.largeText) RAIL_WIDTH_LARGE else RAIL_WIDTH
    val label = labelSize(destinations, width - LABEL_AIR)
    BoxWithConstraints(modifier.width(width).fillMaxHeight()) {
        val marked = maxHeight >= RAIL_HEAD + RAIL_ITEM * destinations.size
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()), horizontalAlignment = Alignment.CenterHorizontally) {
            if (marked) BrandMark(Modifier.padding(top = Space.s5, bottom = Space.s6), size = RAIL_MARK) else Spacer(Modifier.height(Space.s1))
            Column(
                Modifier.fillMaxWidth().selectableGroup().testTag("nav-rail").drawBehind {
                    if (index < 0) return@drawBehind
                    val area = GeoSize(PILL_WIDTH.toPx(), PILL_HEIGHT.toPx())
                    drawRoundRect(pill, Offset((size.width - area.width) / 2, RAIL_ITEM.toPx() * position + ITEM_TOP.toPx()), area, CornerRadius(area.height / 2))
                },
            ) {
                destinations.forEach { NavigationItem(it, it == current, badges[it] ?: NavBadge.None, label, { onOpen(it) }, Modifier.fillMaxWidth().height(RAIL_ITEM)) }
            }
        }
    }
}

/**
 * The one size of all labels: it follows the font scale up to 1.3 and stays below that where the longest word
 * ("Einstellungen") would not fit its [slot], so no label is cut and none is smaller than its neighbours.
 */
@Composable
private fun labelSize(destinations: List<Destination>, slot: Dp): TextUnit {
    val style = MaterialTheme.typography.labelSmall.copy(fontWeight = FontWeight.SemiBold, fontSize = cappedSp(LABEL_SP))
    val labels = destinations.map { stringResource(it.label) }
    val measurer = rememberTextMeasurer()
    val room = with(LocalDensity.current) { slot.toPx() }
    return remember(labels, style, room, measurer) {
        val widest = labels.maxOfOrNull { measurer.measure(it, style, softWrap = false, maxLines = 1).size.width } ?: 0
        if (widest <= room) style.fontSize else style.fontSize * (room / widest)
    }
}

@Composable
private fun NavigationItem(target: Destination, selected: Boolean, badge: NavBadge, label: TextUnit, onClick: () -> Unit, modifier: Modifier) {
    val colors = MaterialTheme.colorScheme
    Column(
        modifier.testTag("nav-${target.name.lowercase()}")
            .selectable(selected, interactionSource = remember { MutableInteractionSource() }, indication = ripple(bounded = false, radius = 40.dp), role = Role.Tab, onClick = onClick)
            .padding(top = ITEM_TOP, bottom = Space.s1),
        horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(Space.half),
    ) {
        Box(Modifier.size(PILL_WIDTH, PILL_HEIGHT), contentAlignment = Alignment.Center) { NavigationIcon(target, selected, badge) }
        Text(
            stringResource(target.label), color = if (selected) colors.onSurface else colors.onSurfaceVariant, fontSize = label, textAlign = TextAlign.Center,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Medium, maxLines = 1, softWrap = false, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelSmall,
        )
    }
}

@Composable
private fun NavigationIcon(target: Destination, selected: Boolean, badge: NavBadge) {
    val colors = MaterialTheme.colorScheme
    val icon = target.icon
    val drawing = @Composable { Icon(icon, null, Modifier.size(22.dp), tint = if (selected) colors.onPrimaryContainer else colors.onSurfaceVariant) }
    when (badge) {
        NavBadge.None -> drawing()
        is NavBadge.Count -> BadgedBox(badge = {
            // The count grows with the font only up to 1.3x so it never covers the icon; TalkBack reads the number.
            MarkBadge(badge.tone, if (badge.count > 99) "99+" else badge.count.toString(), Modifier.testTag("nav-badge-count").semantics { contentDescription = badge.count.toString() })
        }) { drawing() }
        is NavBadge.Dot -> {
            // Hue is not the only cue: a problem (Error) is a larger badge with "!", a warning a small dot.
            val error = badge.tone == StatusTone.Error
            val description = stringResource(if (error) R.string.nav_badge_attention else R.string.nav_badge_warning)
            BadgedBox(badge = { MarkBadge(badge.tone, if (error) "!" else null, Modifier.testTag("nav-badge-dot:${badge.tone.name.lowercase()}").semantics { contentDescription = description }) }) { drawing() }
        }
        is NavBadge.Alert -> {
            val description = stringResource(badge.says)
            BadgedBox(badge = { MarkBadge(StatusTone.Attention, "!", Modifier.testTag("nav-badge-alert").semantics { contentDescription = description }) }) { drawing() }
        }
    }
}

/** The filled mark: amber with dark ink for what waits, red for what failed; without a word a bare dot. */
@Composable
private fun MarkBadge(tone: StatusTone, text: String?, modifier: Modifier) {
    val status = AppTheme.status
    val error = tone == StatusTone.Error
    val fill = when { error -> status.error; text == null -> status.attentionMark; else -> status.attentionFill }
    Badge(modifier, containerColor = fill, contentColor = if (error) MaterialTheme.colorScheme.onError else status.onAttentionFill) {
        if (text != null) Text(text, fontSize = cappedSp(BADGE_SP), lineHeight = cappedSp(BADGE_LINE_SP), fontWeight = FontWeight.SemiBold, maxLines = 1, softWrap = false)
    }
}

private const val LABEL_SP = 12f
/** What stays free between the labels of two neighbours. */
private val LABEL_AIR = 4.dp
private const val BADGE_SP = 12f
/** The line height grows with the cap too; uncapped it made the badge taller than the icon at 2.0x. */
private const val BADGE_LINE_SP = 14f

/** The words and drawings of the console's own navigation (`frontend/src/lib/nav.ts`). */
internal val Destination.label: Int get() = when (this) {
    Destination.Overview -> R.string.nav_overview
    Destination.Inbox -> R.string.nav_inbox
    Destination.Chat -> R.string.ichat_nav
    Destination.Quotas -> R.string.nav_quotas
    Destination.Hosts -> R.string.nav_hosts
    Destination.Settings -> R.string.settings_title
}

internal val Destination.icon: ImageVector get() = when (this) {
    Destination.Overview -> AppIcons.Overview
    Destination.Inbox -> AppIcons.Agents
    Destination.Chat -> AppIcons.Chat
    Destination.Quotas -> AppIcons.Accounts
    Destination.Hosts -> AppIcons.Hosts
    Destination.Settings -> AppIcons.Settings
}
