package io.uggs.orchestrator.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/** Shapes (PLAN §1.7): chips 8, cards and row containers 12, bubbles 18, sheets and FAB 28. */
object AppShape {
    val Chip = RoundedCornerShape(8.dp)
    val Card = RoundedCornerShape(12.dp)
    val Bubble = RoundedCornerShape(18.dp)
    val Sheet = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)
    val Fab = RoundedCornerShape(28.dp)
    val Pill = RoundedCornerShape(50)
}

val AppShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = AppShape.Chip,
    medium = AppShape.Card,
    large = RoundedCornerShape(18.dp),
    extraLarge = RoundedCornerShape(28.dp),
)
