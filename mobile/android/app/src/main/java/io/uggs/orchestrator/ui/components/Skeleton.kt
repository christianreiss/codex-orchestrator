package io.uggs.orchestrator.ui.components

import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled

/** The loading state of a list: [count] row placeholders with a gentle pulse (static with animations off). */
@Composable
fun SkeletonList(modifier: Modifier = Modifier, count: Int = 6) {
    val alpha = if (rememberAnimationsEnabled()) {
        rememberInfiniteTransition(label = "skeleton").animateFloat(0.55f, 1f, infiniteRepeatable(tween(900), RepeatMode.Reverse), label = "alpha").value
    } else 1f
    val loading = stringResource(R.string.loading)
    Column(modifier.fillMaxWidth().semantics { contentDescription = loading }.alpha(alpha), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        repeat(count) { index -> SkeletonRow(widthFraction = if (index % 3 == 1) 0.55f else 0.75f) }
    }
}

@Composable
fun SkeletonRow(modifier: Modifier = Modifier, widthFraction: Float = 0.7f) {
    val fill = MaterialTheme.colorScheme.surfaceContainerHigh
    Row(modifier.fillMaxWidth().heightIn(min = Size.RowMin).padding(horizontal = Space.s3 + 3.dp, vertical = Space.s2), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3 + 3.dp)) {
        Box(Modifier.size(Size.AvatarRow).background(fill, CircleShape))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            Box(Modifier.fillMaxWidth(widthFraction).height(14.dp).background(fill, AppShape.Chip))
            Box(Modifier.fillMaxWidth(widthFraction * 0.8f).height(12.dp).background(fill.copy(alpha = 0.7f), AppShape.Chip))
        }
    }
}
