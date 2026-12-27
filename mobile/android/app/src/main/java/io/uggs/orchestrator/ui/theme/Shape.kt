package io.uggs.orchestrator.ui.theme

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/** Radii grow with the thing: small parts 6, chips 8, controls and rows 12, panels 16, bubbles 18, sheets 24. */
object AppShape {
    val Small = RoundedCornerShape(6.dp)
    val Chip = RoundedCornerShape(8.dp)
    /** Buttons, fields, the segmented control and the press area of a row. */
    val Control = RoundedCornerShape(12.dp)
    /** One sheet of rows that belong together. */
    val Panel = RoundedCornerShape(16.dp)
    val Bubble = RoundedCornerShape(18.dp)
    val Sheet = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp)
    val Pill = RoundedCornerShape(50)
}

val AppShapes = Shapes(
    extraSmall = AppShape.Chip,
    small = AppShape.Chip,
    medium = AppShape.Control,
    large = AppShape.Panel,
    extraLarge = RoundedCornerShape(24.dp),
)
