package io.uggs.orchestrator.feature.quotas

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.pager.PagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeoSize
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.core.time.RelativeTime
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.WindowClass
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import kotlin.math.ceil
import kotlin.math.floor

/** What an engine's tab says besides its name; only a [loud] word asks for somebody. */
internal sealed interface TabWord {
    val loud: Boolean
    data class SignIns(val count: Int) : TabWord { override val loud get() = true }
    data object NoAccount : TabWord { override val loud get() = true }
    data class Quota(val word: QuotaWord) : TabWord { override val loud get() = word.warns }
    data class Pace(val verdict: PaceVerdict) : TabWord { override val loud get() = verdict == PaceVerdict.TooHot }
}

/** The first of these an engine has: a sign-in to repair, no account to work with, a limit before the reset, its pace. */
internal fun tabWord(usage: EngineUsage): TabWord? {
    val signIn = usage.signIn
    val pace = usage.pace?.verdict
    return when {
        signIn is SignInState.Attention -> TabWord.SignIns(signIn.count)
        signIn == SignInState.NoUsable -> TabWord.NoAccount
        usage.word?.warns == true -> TabWord.Quota(usage.word)
        pace == PaceVerdict.TooHot -> TabWord.Pace(pace)
        usage.word != null -> TabWord.Quota(usage.word)
        pace != null && pace != PaceVerdict.NoData && pace != PaceVerdict.Unknown -> TabWord.Pace(pace)
        else -> null
    }
}

@Composable
private fun tabWordText(word: TabWord): String = when (word) {
    is TabWord.SignIns -> pluralStringResource(R.plurals.overview_need_you, word.count, word.count)
    TabWord.NoAccount -> stringResource(R.string.quotas_pool_no_usable)
    is TabWord.Quota -> quotaWordText(word.word)
    is TabWord.Pace -> stringResource(paceLabel(word.verdict))
}

/** Where a tab's label stands in the row. */
@Immutable
private data class Spot(val x: Float, val width: Float)

/**
 * The engines as tabs, as on the console: on a phone the logos stand over the names, all in one row, and a tab says more
 * only when somebody has to act; from 600 dp a quiet line under the name says how the engine stands. The line under the open
 * tab follows the finger. Where the tabs do not share the row evenly (from 600 dp and at large text) it scrolls sideways.
 */
@Composable
internal fun EngineTabs(engines: List<EngineUsage>, now: Long, pager: PagerState, onSelect: (Int) -> Unit, modifier: Modifier = Modifier) {
    val large = Layout.largeText
    val wide = Layout.windowClass != WindowClass.Compact && !large
    val scrolls = large || wide
    val spots = remember(engines.size, scrolls, wide) { mutableStateMapOf<Int, Spot>() }
    val scroll = rememberScrollState()
    val line = MaterialTheme.colorScheme.primary
    val frame = remember { arrayOfNulls<LayoutCoordinates>(1) }
    if (scrolls) LaunchedEffect(pager.targetPage, spots[pager.targetPage]) { spots[pager.targetPage]?.let { scroll.animateScrollTo(it.x.toInt()) } }
    Row(
        modifier.fillMaxWidth().then(if (scrolls) Modifier.horizontalScroll(scroll) else Modifier).height(IntrinsicSize.Min).selectableGroup().testTag("engine-tabs")
            .onPlaced { frame[0] = it }
            .drawWithContent {
                drawContent()
                val at = (pager.currentPage + pager.currentPageOffsetFraction).coerceIn(0f, (engines.size - 1).coerceAtLeast(0).toFloat())
                val from = spots[floor(at).toInt()] ?: return@drawWithContent
                val to = spots[ceil(at).toInt()] ?: from
                val part = at - floor(at)
                val thick = 2.dp.toPx()
                drawRoundRect(line, Offset(from.x + (to.x - from.x) * part, size.height - thick), GeoSize(from.width + (to.width - from.width) * part, thick), CornerRadius(thick / 2))
            },
        horizontalArrangement = Arrangement.spacedBy(if (scrolls) Space.s5 else 0.dp),
    ) {
        engines.forEachIndexed { index, engine ->
            // The line stands under the label, not under the whole share of the row its tab takes.
            val placed: (LayoutCoordinates) -> Unit = { label ->
                frame[0]?.takeIf { it.isAttached && label.isAttached }?.let { spots[index] = Spot(it.localPositionOf(label, Offset.Zero).x, label.size.width.toFloat()) }
            }
            EngineTab(engine, now, selected = pager.targetPage == index, even = !scrolls, wide = wide, onPlaced = placed) { onSelect(index) }
        }
    }
}

@Composable
private fun RowScope.EngineTab(usage: EngineUsage, now: Long, selected: Boolean, even: Boolean, wide: Boolean, onPlaced: (LayoutCoordinates) -> Unit, onClick: () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val word = tabWord(usage)
    val text = word?.let { tabWordText(it) }
    val accounts = if (usage.accounts == 0) stringResource(R.string.overview_no_accounts) else pluralStringResource(R.plurals.overview_accounts, usage.accounts, usage.accounts)
    val says = listOfNotNull(engineName(usage.engine), accounts, text).joinToString(", ")
    val name = buildAnnotatedString {
        append(engineName(usage.engine))
        if (usage.accounts > 0) withStyle(SpanStyle(color = colors.onSurfaceVariant, fontWeight = FontWeight.Normal)) { append(" " + usage.accounts) }
    }
    val ink = if (selected) colors.onSurface else colors.onSurfaceVariant
    Column(
        (if (even) Modifier.weight(1f) else Modifier).fillMaxHeight().clip(AppShape.Small).testTag("engine-tab:${usage.engine}")
            .selectable(selected, role = Role.Tab, onClick = onClick).clearAndSetSemantics { contentDescription = says }
            .heightIn(min = 56.dp).padding(horizontal = Space.half, vertical = Space.s2),
        horizontalAlignment = if (even) Alignment.CenterHorizontally else Alignment.Start,
    ) {
        val measured = Modifier.onPlaced(onPlaced)
        if (wide) Row(measured, horizontalArrangement = Arrangement.spacedBy(Space.s2 + Space.half)) {
            EngineLogo(Engine.of(usage.engine), size = Size.EngineLogoRow, tint = ink)
            Column {
                Text(name, style = MaterialTheme.typography.titleSmall, color = ink, maxLines = 1)
                val reset = usage.reset?.let { stringResource(R.string.quotas_time_resets, stringResource(R.string.quotas_reset_in, durationText(RelativeTime.between(now, it.at)))) }
                Text(
                    buildAnnotatedString {
                        if (text != null) withStyle(if (word.loud) SpanStyle(color = StatusTone.Attention.colors().foreground, fontWeight = FontWeight.Medium) else SpanStyle()) { append(text) }
                        if (reset != null) append((if (text != null) " · " else "") + reset)
                    },
                    style = MaterialTheme.typography.labelMedium.copy(fontWeight = FontWeight.Normal), color = colors.onSurfaceVariant, maxLines = 1,
                )
            }
        } else Column(measured, horizontalAlignment = Alignment.CenterHorizontally) {
            EngineLogo(Engine.of(usage.engine), size = Size.EngineLogoRow, tint = ink)
            Text(name, Modifier.padding(top = Space.s1), style = MaterialTheme.typography.titleSmall.copy(fontWeight = FontWeight.Medium), color = ink, maxLines = 1)
            if (word?.loud == true) Text(text.orEmpty(), style = MaterialTheme.typography.labelSmall, color = StatusTone.Attention.colors().foreground, textAlign = TextAlign.Center, maxLines = 2)
        }
    }
}
