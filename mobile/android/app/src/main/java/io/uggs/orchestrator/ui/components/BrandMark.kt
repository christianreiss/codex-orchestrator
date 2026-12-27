package io.uggs.orchestrator.ui.components

import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R

/** The mark of the product, the same drawing as the console's (`BrandMark.svelte`). Decorative: a name stands beside it. */
@Composable
fun BrandMark(modifier: Modifier = Modifier, size: Dp = 32.dp) {
    Image(painterResource(R.drawable.ic_companion), null, modifier.size(size).clip(RoundedCornerShape(percent = 28)))
}
