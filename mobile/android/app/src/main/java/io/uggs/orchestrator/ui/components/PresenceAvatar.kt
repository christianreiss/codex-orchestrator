package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.takeOrElse
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size

/**
 * What the mark at an avatar says, in the language of [StatusDot]: at work, there, asleep. Offline and Ended have no mark,
 * their logo is pale. The word is always said elsewhere (the row's status line and the state description).
 */
enum class Presence { Working, Ready, Busy, Sleeping, Offline, Ended }

private fun Presence.dot(): DotState? = when (this) {
    Presence.Working -> DotState.Working
    Presence.Ready, Presence.Busy -> DotState.On
    Presence.Sleeping -> DotState.Off
    Presence.Offline, Presence.Ended -> null
}

/** The colour an avatar lies on, when that is not the page: a selected row lends its tint to the ring around the mark. */
val LocalAvatarGround = compositionLocalOf { Color.Unspecified }

/**
 * An agent's face: the logo of its engine in ink on a quiet disc, its state as a mark at the edge. An engine has no colour
 * of its own: colour is kept for what a person has to act on. [attention]: it waits for the operator, whatever it does.
 */
@Composable
fun PresenceAvatar(
    engine: Engine,
    presence: Presence?,
    modifier: Modifier = Modifier,
    size: Dp = Size.AvatarRow,
    contentDescription: String? = null,
    attention: Boolean = false,
) {
    val pale = presence == Presence.Offline || presence == Presence.Ended
    AvatarFrame(size, if (attention) DotState.Attention else presence?.dot(), contentDescription, modifier) {
        EngineLogo(engine, size = size * 0.5f, tint = MaterialTheme.colorScheme.onSurface.copy(alpha = if (pale) 0.45f else 0.88f), glyph = false)
    }
}

/** The sign of a room by its kind, as on the console; [builtin] is the operator's announcement group. */
fun roomIcon(kind: String?, builtin: String? = null): ImageVector = when {
    builtin == "all" -> AppIcons.Announcement
    kind == "conference" -> AppIcons.Chat
    kind == "group" -> AppIcons.People
    kind == "host" -> AppIcons.Hosts
    else -> AppIcons.Room
}

/** A room: a rounded square with its sign, so it never reads as one agent. Its counts stand in words beside it. */
@Composable
fun RoomAvatar(online: Int, working: Boolean, modifier: Modifier = Modifier, size: Dp = Size.AvatarRow, contentDescription: String? = null, icon: ImageVector = AppIcons.Room) {
    AvatarFrame(size, if (working) DotState.Working else null, contentDescription, modifier, square = true) {
        Icon(icon, null, Modifier.size(size * 0.45f), tint = MaterialTheme.colorScheme.onSurface.copy(alpha = if (online == 0) 0.45f else 0.8f))
    }
}

/** Anything else with a state of its own (a host): its glyph on the same disc, with the same mark. */
@Composable
fun MarkedAvatar(icon: ImageVector, mark: DotState?, modifier: Modifier = Modifier, size: Dp = Size.AvatarRow, pale: Boolean = false) {
    AvatarFrame(size, mark, null, modifier) {
        Icon(icon, null, Modifier.size(size * 0.45f), tint = MaterialTheme.colorScheme.onSurface.copy(alpha = if (pale) 0.45f else 0.8f))
    }
}

@Composable
private fun AvatarFrame(size: Dp, mark: DotState?, contentDescription: String?, modifier: Modifier, square: Boolean = false, face: @Composable () -> Unit) {
    val colors = MaterialTheme.colorScheme
    val ground = LocalAvatarGround.current
    val disc = if (ground == Color.Unspecified) (if (AppTheme.isDark) colors.surfaceContainerHigh else colors.surfaceContainer) else AppTheme.status.control
    Box(modifier.clearAndSetSemantics { if (contentDescription != null) this.contentDescription = contentDescription }.size(size), contentAlignment = Alignment.Center) {
        Box(Modifier.size(size).background(disc, if (square) AppShape.Control else CircleShape), contentAlignment = Alignment.Center) { face() }
        if (mark != null) {
            val dot = (size * 0.25f).coerceAtLeast(9.dp)
            Box(Modifier.align(Alignment.BottomEnd).offset(2.dp, 2.dp).background(ground.takeOrElse { colors.surface }, CircleShape).padding(2.dp)) { StatusDot(mark, size = dot) }
        }
    }
}

/** A disc with a glyph for a waiting item that is not a conversation (an access request, a failed send, a start). */
@Composable
fun ToneAvatar(icon: ImageVector, tone: StatusTone, modifier: Modifier = Modifier, size: Dp = Size.AvatarRow) {
    val colors = tone.colors()
    Box(modifier.size(size).background(colors.container, CircleShape), contentAlignment = Alignment.Center) {
        Icon(icon, null, Modifier.size(size * 0.5f), tint = colors.onContainer)
    }
}
