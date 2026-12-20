package io.uggs.orchestrator.ui.theme

import androidx.compose.ui.unit.dp

/** Spacing on a 4 dp grid: `s1..s8 = 4, 8, 12, 16, 20, 24, 32, 40`. */
object Space {
    val s1 = 4.dp
    val s2 = 8.dp
    val s3 = 12.dp
    val s4 = 16.dp
    val s5 = 20.dp
    val s6 = 24.dp
    val s7 = 32.dp
    val s8 = 40.dp
    /** Half a step, off the grid on purpose: the optical gap between list rows and between a row's text lines. */
    val half = 2.dp
}

/** Sizes that are tokens, never literals in screens. */
object Size {
    /** The minimum touch target. */
    val TouchMin = 48.dp
    /** List rows grow with their content (`heightIn(min)`), never a fixed height. */
    val RowMin = 64.dp
    val AvatarRow = 40.dp
    val AvatarBar = 32.dp
    val EngineLogoSmall = 16.dp
    val UsageBar = 8.dp
    /** Ring gauges (Quotas): the engine dial in the summary, an account's ring in its row, the pool ring in an engine header, the hero ring in the account sheet. */
    val RingMini = 44.dp
    val RingAccount = 84.dp
    val RingPool = 96.dp
    val RingHero = 144.dp
    /** A glyph beside a label inside a chip (lock, clock). */
    val Glyph = 14.dp
    /** An icon inline with body or label text. */
    val IconInline = 16.dp
    val IconSmall = 18.dp
    /** An engine logo in a detail list row. */
    val EngineLogoRow = 20.dp
    /** The glyph inside a 40 dp avatar. */
    val AvatarGlyph = 22.dp
    val Icon = 24.dp
    /** Minimum heights of a compact status chip and of a tappable chip's visible pill. */
    val ChipCompact = 24.dp
    val Chip = 32.dp
    /** Space under a list's last row so an extended FAB (56 dp + 16 dp margin + 16 dp air) never covers it. */
    val FabClearance = 88.dp
}

/** Horizontal page gutters: 16 dp on phones, 24 dp from 600 dp. */
object Gutter {
    val Compact = 16.dp
    val Wide = 24.dp
}

/** Max content widths: forms and sheets 640, chat timeline 760, lists 960 in a single pane, quotas grid 1280. */
object MaxWidth {
    val Form = 640.dp
    val Chat = 760.dp
    val List = 960.dp
    val Grid = 1280.dp
    /** The list pane of a two-pane layout is clamped to 340–420 dp. */
    val PaneListMin = 340.dp
    val PaneListMax = 420.dp
}
