package io.uggs.orchestrator.ui.components

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.add
import androidx.compose.foundation.layout.calculateEndPadding
import androidx.compose.foundation.layout.calculateStartPadding
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.TopAppBarScrollBehavior
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.Motion

/** What the shell lends every screen: the link banner. Provided by `navigation/AppShell`; features never build their own. */
@Immutable
data class ShellChrome(val banner: LinkBannerState? = null, val onRetry: () -> Unit = {})

val LocalShellChrome = compositionLocalOf { ShellChrome() }

/**
 * A screen with its own top bar (each pane has its own) and the link banner below it: the title at the left, the page's
 * actions at the right, the main one last as a filled button ([HeadButton]). [onBack] shows a back arrow and marks the
 * screen as a detail screen. Content gets the scaffold padding; it handles its own gutters.
 * The bar keeps the page's colour; a hairline appears under it as soon as content has scrolled beneath.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppScaffold(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    onBack: (() -> Unit)? = null,
    /** What stands before the title where there is no way back: the button of a list that slides in. */
    leading: (@Composable () -> Unit)? = null,
    showBanner: Boolean = true,
    scrollBehavior: TopAppBarScrollBehavior? = null,
    titleContent: (@Composable () -> Unit)? = null,
    /** The bar's height when the title needs more than the default 64 dp (a wrapped title at larger text). */
    barHeight: Dp? = null,
    actions: @Composable RowScope.() -> Unit = {},
    floatingActionButton: @Composable () -> Unit = {},
    snackbarHost: @Composable () -> Unit = {},
    /**
     * The max width of the screen's centred content column ([MaxWidth.Form], [MaxWidth.List]): on a wide window the
     * back arrow and title move in by the same margin, so they line up with the column instead of the window edge.
     */
    contentMaxWidth: Dp? = null,
    /** What stays under the title while the page scrolls: its search, its tabs. The hairline runs below it. */
    pinned: (@Composable () -> Unit)? = null,
    /** Tabs stand on their line, scrolled or not. */
    pinnedEdge: Boolean = false,
    content: @Composable ColumnScope.(PaddingValues) -> Unit,
) {
    val chrome = LocalShellChrome.current
    val scroll = scrollBehavior ?: TopAppBarDefaults.pinnedScrollBehavior()
    Scaffold(
        modifier = modifier.nestedScroll(scroll.nestedScrollConnection),
        topBar = {
            BoxWithConstraints {
              // The title starts on the page's gutter, whatever the bar's own inset is.
              val inset = (contentMaxWidth?.let { ((maxWidth - it) / 2).coerceAtLeast(0.dp) } ?: 0.dp) + (Layout.gutter - BAR_INSET).coerceAtLeast(0.dp)
              Column {
                TopAppBar(
                    title = {
                        if (titleContent != null) titleContent() else Column {
                            Text(title, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.titleLarge)
                            if (subtitle != null) Text(subtitle, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    },
                    navigationIcon = {
                        if (onBack != null) IconButton(onBack, Modifier.testTag("back")) { Icon(AppIcons.Back, stringResource(R.string.action_back)) }
                        else leading?.invoke()
                    },
                    actions = actions,
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.surface,
                        scrolledContainerColor = MaterialTheme.colorScheme.surface,
                    ),
                    scrollBehavior = scroll,
                    expandedHeight = barHeight ?: TopAppBarDefaults.TopAppBarExpandedHeight,
                    // The container keeps the full width (its scrolled colour too); only its content moves in.
                    windowInsets = TopAppBarDefaults.windowInsets.add(WindowInsets(left = inset, right = inset)),
                )
                if (pinned != null) Box(Modifier.windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal))) { pinned() }
                val scrolled by remember(scroll) { derivedStateOf { scroll.state.overlappedFraction > 0.01f } }
                val edge by animateColorAsState(MaterialTheme.colorScheme.outlineVariant.let { if (scrolled || pinnedEdge) it else it.copy(alpha = 0f) }, tween(Motion.CROSSFADE_MS), label = "bar-edge")
                HorizontalDivider(thickness = 1.dp, color = edge)
                if (showBanner) LinkBanner(chrome.banner, chrome.onRetry)
              }
            }
        },
        floatingActionButton = floatingActionButton,
        snackbarHost = snackbarHost,
        containerColor = MaterialTheme.colorScheme.surface,
        contentWindowInsets = WindowInsets.safeDrawing.only(WindowInsetsSides.Horizontal + WindowInsetsSides.Bottom),
    ) { padding ->
        val direction = LocalLayoutDirection.current
        Column(Modifier.fillMaxSize().padding(top = padding.calculateTopPadding(), start = padding.calculateStartPadding(direction), end = padding.calculateEndPadding(direction))) {
            content(PaddingValues(bottom = padding.calculateBottomPadding()))
        }
    }
}

/** How far a Material top bar sets its title in by itself. */
private val BAR_INSET = 16.dp
