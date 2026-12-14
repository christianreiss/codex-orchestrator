package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.add
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.calculateEndPadding
import androidx.compose.foundation.layout.calculateStartPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Badge
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.TopAppBarScrollBehavior
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.Size

/**
 * What the shell lends every screen's chrome: the link banner, the Settings avatar and its target.
 * Provided by `navigation/AppRoot`; features never build their own banner or settings button.
 */
@Immutable
data class ShellChrome(
    val banner: LinkBannerState? = null,
    val onRetry: () -> Unit = {},
    /** Null hides the Settings avatar (e.g. while Settings itself is open). */
    val onSettings: (() -> Unit)? = null,
    /** The signed-in user's initial for the avatar; null shows the settings glyph. */
    val userInitial: String? = null,
    /** A small dot on the avatar when Settings needs attention (notifications blocked). */
    val settingsAttention: Boolean = false,
)

val LocalShellChrome = compositionLocalOf { ShellChrome() }

/**
 * The Settings avatar button at the end of every top-level app bar: the user's initial on the
 * primary container, 32 dp inside a 48 dp target.
 */
@Composable
fun SettingsAvatarButton(onClick: () -> Unit, initial: String?, modifier: Modifier = Modifier, attention: Boolean = false) {
    // The badge is never colour alone: it carries "!" and the button says why ("Settings · notifications are
    // blocked"), the only reason it is shown today (AN7 R1-19).
    val description = if (attention) stringResource(R.string.settings_title_attention) else stringResource(R.string.settings_title)
    IconButton(onClick, modifier.testTag("settings-avatar").size(Size.TouchMin).semantics { contentDescription = description }) {
        BadgedBox(badge = {
            if (attention) Badge(Modifier.testTag("settings-avatar-badge"), containerColor = MaterialTheme.colorScheme.error, contentColor = MaterialTheme.colorScheme.onError) {
                Text("!", fontSize = cappedSp(12f), lineHeight = cappedSp(14f), fontWeight = FontWeight.Bold, maxLines = 1)
            }
        }) {
            Surface(Modifier.size(Size.AvatarBar), shape = CircleShape, color = MaterialTheme.colorScheme.primaryContainer, contentColor = MaterialTheme.colorScheme.onPrimaryContainer) {
                Box(contentAlignment = Alignment.Center) {
                    if (initial.isNullOrBlank()) Icon(AppIcons.Settings, null, Modifier.size(Size.IconSmall))
                    // The letter is decoration; the button says "Settings".
                    else Text(initial.take(1).uppercase(), Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.titleSmall)
                }
            }
        }
    }
}

/**
 * A screen with its own top bar (each pane has its own), the link banner below it and, on
 * top-level screens, the Settings avatar as the last action. [onBack] shows a back arrow and marks the
 * screen as a detail screen (no avatar). Content gets the scaffold padding; it handles its own gutters.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AppScaffold(
    title: String,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    onBack: (() -> Unit)? = null,
    showSettings: Boolean = onBack == null,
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
    content: @Composable ColumnScope.(PaddingValues) -> Unit,
) {
    val chrome = LocalShellChrome.current
    Scaffold(
        modifier = if (scrollBehavior != null) modifier.nestedScroll(scrollBehavior.nestedScrollConnection) else modifier,
        topBar = {
            BoxWithConstraints {
              val inset = contentMaxWidth?.let { ((maxWidth - it) / 2).coerceAtLeast(0.dp) } ?: 0.dp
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
                    },
                    actions = {
                        actions()
                        val open = chrome.onSettings
                        if (showSettings && open != null) SettingsAvatarButton(open, chrome.userInitial, attention = chrome.settingsAttention)
                    },
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.surface,
                        scrolledContainerColor = MaterialTheme.colorScheme.surfaceContainer,
                    ),
                    scrollBehavior = scrollBehavior,
                    expandedHeight = barHeight ?: TopAppBarDefaults.TopAppBarExpandedHeight,
                    // The container keeps the full width (its scrolled colour too); only its content moves in.
                    windowInsets = TopAppBarDefaults.windowInsets.add(WindowInsets(left = inset, right = inset)),
                )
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
