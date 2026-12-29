package io.uggs.orchestrator.chat.ui

import android.graphics.Bitmap
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.rememberTextMeasurer
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.SheetRows
import io.uggs.orchestrator.chat.data.original
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppMenu
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.ErrorState
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.Segment
import io.uggs.orchestrator.ui.components.SegmentedControl
import io.uggs.orchestrator.ui.components.SelectField
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.launch

/** One file, as far as the phone or the server can show it. */
@Composable
fun ChatFileEntry(session: SessionGraph, file: FileRef, navigator: AppNavigator) {
    val vm: ChatFileViewModel = viewModel(key = "chat-file:${session.connection.owner}:${file.id}") { ChatFileViewModel(session.chatFileStore, session.chat.api, file) }
    val view by vm.view.collectAsState()
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val out = rememberFileOut { text -> scope.launch { snackbar.showSnackbar(text) } }
    val send: (Way) -> Unit = { way -> out.send(way) { session.chatFileStore.original(file) } }
    AppScaffold(
        file.name.substringAfterLast('/'), Modifier.testTag("screen-chat-file"), subtitle = stringResource(fileKind(file.kind)) + if (file.sizeBytes > 0) " · " + fileSize(file.sizeBytes) else "",
        onBack = navigator::back,
        actions = {
            IconButton({ send(Way.Share) }, Modifier.testTag("file-share"), enabled = !out.busy) { Icon(AppIcons.Share, stringResource(R.string.ichat_f_share)) }
            var shown by remember { mutableStateOf(false) }
            Box {
                IconButton({ shown = true }, Modifier.testTag("file-menu")) { Icon(AppIcons.More, stringResource(R.string.ichat_f_more)) }
                AppMenu(shown, { shown = false }) {
                    DropdownMenuItem({ Text(stringResource(R.string.ichat_f_open_with)) }, { shown = false; send(Way.Open) }, Modifier.testTag("file-open"), enabled = !out.busy)
                    DropdownMenuItem({ Text(stringResource(R.string.ichat_f_save)) }, { shown = false; send(Way.Save) }, Modifier.testTag("file-save"), enabled = !out.busy)
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
    ) { padding ->
        Box(Modifier.weight(1f).fillMaxWidth()) {
            when (val now = view) {
                FileView.Loading -> Fetching()
                is FileView.Failed -> ErrorState(stringResource(R.string.ichat_f_file_failed), body = errorText(now.error), onRetry = vm::load)
                FileView.None -> EmptyState(stringResource(R.string.ichat_f_no_preview), Modifier.testTag("file-none"), icon = fileIcon(file.kind), body = stringResource(R.string.ichat_f_no_preview_body), tone = StatusTone.Neutral,
                    primary = StateAction(stringResource(R.string.ichat_f_open_with)) { send(Way.Open) }, secondary = StateAction(stringResource(R.string.ichat_f_save)) { send(Way.Save) })
                is FileView.Picture -> Picture(now, file.name, Modifier.padding(padding))
                is FileView.Pages -> Pages(now.count, vm, padding)
                is FileView.Words -> SourceText(now.blocks, padding, code = now.code, note = if (now.truncated) stringResource(R.string.ichat_f_truncated) else null)
                is FileView.Table -> Sheets(now.sheets, padding)
            }
        }
    }
}

/** Something is on its way; what, stands in the bar. */
@Composable
internal fun Fetching(text: String? = null) {
    val loading = text ?: stringResource(R.string.loading)
    Column(Modifier.fillMaxSize().semantics(mergeDescendants = true) { contentDescription = loading }, verticalArrangement = Arrangement.spacedBy(Space.s3, Alignment.CenterVertically), horizontalAlignment = Alignment.CenterHorizontally) {
        CircularProgressIndicator(Modifier.size(Size.Icon), strokeWidth = 2.dp)
        if (text != null) Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

// ---- A picture ----

@Composable
private fun Picture(shown: FileView.Picture, name: String, modifier: Modifier) {
    var unreadable by remember(shown) { mutableStateOf(false) }
    val bitmap by produceState<Bitmap?>(null, shown) { value = decodeSampled(shown.file, CLOSE_PX); unreadable = value == null }
    val picture = bitmap
    when {
        picture != null -> ZoomImage(remember(picture) { picture.asImageBitmap() }, name, modifier.fillMaxSize().testTag("file-picture"))
        unreadable -> EmptyState(stringResource(R.string.ichat_f_no_preview), icon = AppIcons.Image, body = stringResource(R.string.ichat_f_no_preview_body), tone = StatusTone.Neutral)
        else -> Fetching()
    }
}
/** A picture that is looked at closely keeps more than the width of a screen. */
private const val CLOSE_PX = 2048

// ---- Pages ----

/** The pages below each other, fetched as the reader comes near them; a tap shows one alone, to look at it closely. */
@Composable
private fun Pages(count: Int, vm: ChatFileViewModel, padding: PaddingValues) {
    var alone by rememberSaveable { mutableStateOf<Int?>(null) }
    val number = alone
    if (number != null) {
        BackHandler { alone = null }
        Column(Modifier.padding(padding)) {
            PageOf(number, count, vm) { page, label -> ZoomImage(remember(page) { page.asImageBitmap() }, label, Modifier.fillMaxWidth().weight(1f).testTag("file-page-alone")) }
            QuietButton({ alone = null }, Modifier.align(Alignment.CenterHorizontally).testTag("file-pages-all")) { Text(stringResource(R.string.ichat_f_all_pages)) }
        }
        return
    }
    LazyColumn(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceContainer).testTag("file-pages"),
        contentPadding = PaddingValues(start = Space.s3, end = Space.s3, top = Space.s3, bottom = Space.s3 + padding.calculateBottomPadding()), verticalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        items(count, key = { it }) { index ->
            Box(Modifier.contentWidth(MaxWidth.Chat)) {
                PageOf(index + 1, count, vm) { page, label ->
                    Image(page.asImageBitmap(), label, Modifier.fillMaxWidth().aspectRatio(page.width.toFloat() / page.height).background(Color.White).clickable(role = Role.Button, onClickLabel = stringResource(R.string.ichat_f_closer)) { alone = index + 1 },
                        contentScale = ContentScale.FillBounds)
                }
            }
        }
    }
}

/** Page [number] once it is there; until then a sheet of its size, so that the list does not jump. */
@Composable
private fun PageOf(number: Int, count: Int, vm: ChatFileViewModel, content: @Composable (Bitmap, String) -> Unit) {
    val label = stringResource(R.string.ichat_f_page, number, count)
    var round by remember(number) { mutableIntStateOf(0) }
    var failed by remember(number) { mutableStateOf(false) }
    val page by produceState<Bitmap?>(null, number, round) {
        failed = false
        value = (vm.page(number) as? ApiResult.Ok)?.value?.let { decodeSampled(it, CLOSE_PX) }
        failed = value == null
    }
    val shown = page
    if (shown != null) content(shown, label)
    else Box(Modifier.fillMaxWidth().aspectRatio(A4).background(MaterialTheme.colorScheme.surface).semantics { contentDescription = label }, contentAlignment = Alignment.Center) {
        if (failed) QuietButton({ round++ }) { Text(stringResource(R.string.ichat_f_page_failed)) } else CircularProgressIndicator(Modifier.size(Size.Icon), strokeWidth = 2.dp)
    }
}
private const val A4 = 210f / 297f

// ---- Text ----

/** A text of any length, piece by piece. Long lines wrap: on a phone nobody reads sideways. [note] stands at its end. */
@Composable
internal fun SourceText(blocks: List<String>, padding: PaddingValues, code: Boolean, modifier: Modifier = Modifier, note: String? = null) {
    val style = if (code) MaterialTheme.typography.bodySmall.monospace else MaterialTheme.typography.bodyLarge
    LazyColumn(modifier.fillMaxSize().testTag("source-text"), contentPadding = PaddingValues(start = Layout.gutter, end = Layout.gutter, top = Space.s3, bottom = Space.s4 + padding.calculateBottomPadding())) {
        items(blocks) { block -> SelectionContainer(Modifier.contentWidth(MaxWidth.Chat)) { Text(block, Modifier.fillMaxWidth(), style = style) } }
        if (note != null) item("note") { Text(note, Modifier.contentWidth(MaxWidth.Chat).padding(top = Space.s4).testTag("source-note"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant) }
    }
}

// ---- Tables ----

@Composable
private fun Sheets(sheets: List<SheetRows>, padding: PaddingValues) {
    var at by rememberSaveable { mutableIntStateOf(0) }
    val sheet = sheets.getOrNull(at) ?: sheets.first()
    Column(Modifier.fillMaxSize().padding(padding)) {
        // A few sheets are tabs, more of them a list to choose from.
        if (sheets.size in 2..TABS) SegmentedControl(sheets.mapIndexed { index, one -> Segment(one.name, "sheet-$index") }, at, { at = it }, Modifier.fillMaxWidth().padding(horizontal = Layout.gutter, vertical = Space.s2))
        else if (sheets.size > TABS) Box(Modifier.padding(horizontal = Layout.gutter, vertical = Space.s2)) {
            SelectField(stringResource(R.string.ichat_f_sheet), sheets.indices.toList(), at, { sheets[it].name }, { at = it }, Modifier.testTag("sheets"), optionTag = { "sheet-$it" })
        }
        if (sheet.rows.isEmpty()) Text(stringResource(R.string.ichat_f_sheet_empty), Modifier.padding(horizontal = Layout.gutter, vertical = Space.s4), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        else SheetTable(sheet, Modifier.weight(1f).fillMaxWidth())
        if (sheet.more) Text(stringResource(R.string.ichat_f_sheet_more), Modifier.padding(horizontal = Layout.gutter, vertical = Space.s2).testTag("sheet-more"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
private const val TABS = 4

/** The first row stays above the others, which scroll in both directions. */
@Composable
private fun SheetTable(sheet: SheetRows, modifier: Modifier) {
    val cell = MaterialTheme.typography.bodyMedium.tabular
    val head = cell.copy(fontWeight = FontWeight.Medium)
    val measurer = rememberTextMeasurer()
    val density = LocalDensity.current
    val widths = remember(sheet, cell, density) {
        columnTexts(sheet.rows).map { text -> with(density) { measurer.measure(text, head, maxLines = 1).size.width.toDp() }.coerceIn(CELL_MIN, CELL_MAX) + Space.s3 * 2 + ROUNDING }
    }
    @Composable fun Line(cells: List<String>, header: Boolean) = Column(if (header) Modifier.background(MaterialTheme.colorScheme.surfaceContainerLow) else Modifier) {
        Row { widths.forEachIndexed { index, width -> Text(cells.getOrElse(index) { "" }, Modifier.width(width).padding(horizontal = Space.s3, vertical = Space.s2), style = if (header) head else cell, maxLines = CELL_LINES, overflow = TextOverflow.Ellipsis) } }
        RowDivider()
    }
    val total = widths.fold(0.dp) { sum: Dp, width -> sum + width }
    Box(modifier.horizontalScroll(rememberScrollState()).testTag("file-table")) {
        LazyColumn(Modifier.width(total).fillMaxHeight()) {
            stickyHeader("head") { Line(sheet.rows.first(), header = true) }
            itemsIndexed(sheet.rows.drop(1)) { _, row -> Line(row, header = false) }
        }
    }
}
private val CELL_MIN = 40.dp
private val CELL_MAX = 240.dp
/** Width and padding are rounded to pixels one by one; a pixel too few would break a word. */
private val ROUNDING = 1.dp
private const val CELL_LINES = 4

/** The longest text of every column, which says how wide it has to be. */
internal fun columnTexts(rows: List<List<String>>): List<String> =
    (0 until (rows.maxOfOrNull { it.size } ?: 0)).map { column -> rows.mapNotNull { it.getOrNull(column) }.flatMap { it.lines() }.maxByOrNull { it.length }.orEmpty() }
