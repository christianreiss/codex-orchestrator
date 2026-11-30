package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.ui.unit.dp

/**
 * The edge of every OutlinedButton. Material 3 draws it in `outlineVariant`, which all but disappears on the
 * selected two-pane row (`secondaryContainer`) in dark, so answer chips read as plain text there (AN7 R1-11).
 * `outline` keeps the 3:1 non-text floor on every surface step and on the row tint (ContrastTest).
 */
@Composable
@ReadOnlyComposable
fun outlinedButtonBorder(enabled: Boolean = true): BorderStroke =
    BorderStroke(1.dp, if (enabled) MaterialTheme.colorScheme.outline else MaterialTheme.colorScheme.onSurface.copy(alpha = 0.12f))
