package io.uggs.orchestrator.ui.components

import androidx.annotation.DrawableRes
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.Size
import java.util.Locale

/** The four engines (lobe-icons artwork, MIT; `assets/third-party/lobe-icons-LICENSE.txt`). Product names stay untranslated. */
enum class Engine(val wire: String, val label: String, @param:DrawableRes val logo: Int?) {
    Codex("codex", "Codex", R.drawable.ic_engine_codex),
    Claude("claude", "Claude", R.drawable.ic_engine_claude),
    Grok("grok", "Grok", R.drawable.ic_engine_grok),
    Kimi("kimi", "Kimi Code", R.drawable.ic_engine_kimi),
    Unknown("", "", null);

    companion object {
        /** Server engine id → engine; anything else is [Unknown] (shown with a terminal glyph). */
        fun of(raw: String?): Engine = when (raw?.trim()?.lowercase(Locale.ROOT)) {
            "codex" -> Codex
            "claude" -> Claude
            "grok" -> Grok
            "kimi" -> Kimi
            else -> Unknown
        }
    }
}

/** The engine's identity colour (avatar tint and quota header accent only; never without the logo). */
@Composable
fun Engine.color(): Color = with(AppTheme.engines) {
    when (this@color) {
        Engine.Codex -> codex
        Engine.Claude -> claude
        Engine.Grok -> grok
        Engine.Kimi -> kimi
        Engine.Unknown -> unknown
    }
}

/**
 * The engine logo, tinted [tint] (the row's content colour by default). [contentDescription] is null when
 * the surrounding row already says the engine. A [glyph] logo (the default) grows with the font scale like a status
 * glyph (FR-33); a logo inside a fixed-size avatar ([glyph] false) does not.
 */
@Composable
fun EngineLogo(engine: Engine, modifier: Modifier = Modifier, size: Dp = Size.EngineLogoSmall, tint: Color = MaterialTheme.colorScheme.onSurfaceVariant, contentDescription: String? = null, glyph: Boolean = true) {
    val logo = engine.logo
    val drawn = if (glyph) glyphSize(size) else size
    if (logo != null) Icon(painterResource(logo), contentDescription, modifier.size(drawn), tint = tint)
    else Icon(AppIcons.Terminal, contentDescription, modifier.size(drawn), tint = tint)
}
