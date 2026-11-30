package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Palette
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import io.uggs.orchestrator.ui.theme.tabular

/**
 * What the avatar ring says (PLAN §1.4 row anatomy): Working = pulsing primary ring; Ready = static green
 * dot; Busy = amber outline; Sleeping = hollow dot; Offline/Ended = dimmed, no mark. The word is always
 * said elsewhere (the row's status line and [contentDescription]).
 */
enum class Presence { Working, Ready, Busy, Sleeping, Offline, Ended }

private const val RING_GAP_DP = 2f
private const val RING_WIDTH_DP = 2f

/**
 * The 40 dp row avatar (32 dp in an app bar): the engine logo on a 16 % engine-colour tint, with the
 * presence mark. The ring is drawn outside the circle, so rows reserve [size] + 6 dp.
 */
@Composable
fun PresenceAvatar(
    engine: Engine,
    presence: Presence?,
    modifier: Modifier = Modifier,
    size: Dp = Size.AvatarRow,
    contentDescription: String? = null,
) {
    val engineColor = engine.color()
    val semantics = if (contentDescription != null) Modifier.clearAndSetSemantics { this.contentDescription = contentDescription } else Modifier.clearAndSetSemantics {}
    Box(modifier.then(semantics).size(size + 6.dp), contentAlignment = Alignment.Center) {
        PresenceRing(presence, size)
        Box(
            Modifier.size(size).alpha(if (presence == Presence.Offline || presence == Presence.Ended) 0.55f else 1f)
                .background(engineColor.copy(alpha = Palette.ENGINE_TINT_ALPHA), CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            EngineLogo(engine, size = size * 0.55f, tint = if (AppTheme.isDark) engineColor else engineColor.darken())
        }
        PresenceDot(presence, Modifier.align(Alignment.BottomEnd), size)
    }
}

/** A room: the group glyph with "online/total" in a small badge (rooms have no single engine). */
@Composable
fun RoomAvatar(online: Int, total: Int, working: Boolean, modifier: Modifier = Modifier, size: Dp = Size.AvatarRow, contentDescription: String? = null) {
    val colors = MaterialTheme.colorScheme
    val semantics = if (contentDescription != null) Modifier.clearAndSetSemantics { this.contentDescription = contentDescription } else Modifier.clearAndSetSemantics {}
    Box(modifier.then(semantics).size(size + 6.dp), contentAlignment = Alignment.Center) {
        PresenceRing(if (working) Presence.Working else null, size)
        Box(Modifier.size(size).alpha(if (online == 0) 0.55f else 1f).background(colors.secondaryContainer, CircleShape), contentAlignment = Alignment.Center) {
            Icon(AppIcons.Room, null, Modifier.size(size * 0.55f), tint = colors.onSecondaryContainer)
        }
        Surface(
            Modifier.align(Alignment.BottomEnd).border(1.5.dp, colors.surface, CircleShape),
            shape = CircleShape,
            color = if (online > 0) AppTheme.status.okContainer else colors.surfaceContainerHighest,
            contentColor = if (online > 0) AppTheme.status.onOkContainer else colors.onSurfaceVariant,
        ) {
            // The badge sits on a fixed-size avatar: its text grows with the font scale only up to 1.3x so "0/12"
            // stays whole at 2.0x; the count is also in the row's content description.
            val fontScale = LocalDensity.current.fontScale
            val badgeSp = (12f * minOf(fontScale, LARGE_TEXT_SCALE) / fontScale).sp
            Text("$online/$total", Modifier.padding(horizontal = 4.dp), style = MaterialTheme.typography.labelSmall.tabular.copy(fontSize = badgeSp, fontWeight = FontWeight.SemiBold), maxLines = 1, softWrap = false)
        }
    }
}

/** An initials avatar (room members): a stable colour per id with white initials at ≥ 4.5:1. */
@Composable
fun InitialsAvatar(initials: String, id: String, modifier: Modifier = Modifier, size: Dp = Size.AvatarRow, presence: Presence? = null, contentDescription: String? = null) {
    val semantics = if (contentDescription != null) Modifier.clearAndSetSemantics { this.contentDescription = contentDescription } else Modifier.clearAndSetSemantics {}
    Box(modifier.then(semantics).size(size + 6.dp), contentAlignment = Alignment.Center) {
        PresenceRing(presence, size)
        Box(Modifier.size(size).background(Color(avatarColorArgb(id)), CircleShape), contentAlignment = Alignment.Center) {
            Text(initials, color = Color.White, fontWeight = FontWeight.SemiBold, maxLines = 1, fontSize = (size.value * if (initials.length > 2) .30f else .38f).sp)
        }
        PresenceDot(presence, Modifier.align(Alignment.BottomEnd), size)
    }
}

@Composable
private fun PresenceRing(presence: Presence?, size: Dp) {
    val ringColor = when (presence) {
        Presence.Working -> MaterialTheme.colorScheme.primary // slop-ok: PLAN 1.0 §1.4 (binding) sets Working = pulsing primary ring and Needs you = attention amber; DESIGN.md 0.10.0 table is stale, update scheduled in AN6.
        Presence.Busy -> AppTheme.status.warning
        else -> return
    }
    val pulse = if (presence == Presence.Working && rememberAnimationsEnabled()) {
        val transition = rememberInfiniteTransition(label = "working-ring")
        // The floor stays at 0.6 so every frame shows a clear ring; the pulse adds emphasis, it never hides the shape.
        transition.animateFloat(0.6f, 1f, infiniteRepeatable(tween(Motion.PULSE_MS / 2, easing = LinearEasing), RepeatMode.Reverse), label = "alpha").value
    } else 1f
    Box(Modifier.fillMaxSize().drawBehind {
        val stroke = RING_WIDTH_DP.dp.toPx()
        val radius = size.toPx() / 2 + RING_GAP_DP.dp.toPx() + stroke / 2
        drawCircle(ringColor.copy(alpha = pulse), radius = radius, center = Offset(this.size.width / 2, this.size.height / 2), style = Stroke(stroke))
    })
}

@Composable
private fun PresenceDot(presence: Presence?, modifier: Modifier, size: Dp) {
    val dot = (size * 0.32f).coerceAtLeast(10.dp)
    val surface = MaterialTheme.colorScheme.surface
    when (presence) {
        Presence.Ready -> Box(modifier.size(dot).background(surface, CircleShape).padding(2.dp).background(AppTheme.status.ok, CircleShape))
        Presence.Sleeping -> Box(modifier.size(dot).background(surface, CircleShape).padding(2.dp).border(2.dp, AppTheme.status.idle, CircleShape))
        else -> Unit
    }
}

/** Engine colours are mid-tones; on the light tint the logo is drawn a little darker to stay legible (≥ 3:1). */
private fun Color.darken(factor: Float = 0.78f) = Color(red * factor, green * factor, blue * factor, alpha)
