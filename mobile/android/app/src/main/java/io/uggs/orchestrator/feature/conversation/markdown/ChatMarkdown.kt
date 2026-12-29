package io.uggs.orchestrator.feature.conversation.markdown

import android.content.ClipData
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.sizeIn
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size as GeometrySize
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.clipRect
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.ParagraphStyle
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextIndent
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.AppTheme
import io.uggs.orchestrator.ui.theme.JetBrainsMono
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.launch

/*
 * A small Markdown subset for chat: headings, paragraphs (line breaks kept),
 * bullet / numbered / task lists, pipe tables, block quotes, fenced code, rules, and inline
 * bold, italic, strike, code and links. The parser is pure Kotlin; HTML is never
 * evaluated, and only http(s) and mailto targets become links.
 */

internal data class MdInline(
    val text: String,
    val bold: Boolean = false,
    val italic: Boolean = false,
    val strike: Boolean = false,
    val code: Boolean = false,
    val link: String? = null,
)

internal data class MdListItem(val marker: String, val depth: Int, val inlines: List<MdInline>)

internal sealed interface MdBlock {
    data class Paragraph(val inlines: List<MdInline>) : MdBlock
    data class Heading(val level: Int, val inlines: List<MdInline>) : MdBlock
    data class ListBlock(val items: List<MdListItem>) : MdBlock
    data class Table(val header: List<List<MdInline>>, val rows: List<List<List<MdInline>>>) : MdBlock
    data class Quote(val blocks: List<MdBlock>) : MdBlock
    data class Code(val language: String?, val code: String) : MdBlock
    data object Rule : MdBlock
}

private val HEADING = Regex("^ {0,3}(#{1,6})\\s+(.*?)\\s*#*\\s*$")
private val RULE = Regex("^ {0,3}([-*_])(\\s*\\1){2,}\\s*$")
private val QUOTE = Regex("^ {0,3}>\\s?(.*)$")
private val LIST_ITEM = Regex("^(\\s*)([-*+]|\\d{1,9}[.)])\\s+(.*)$")
private val FENCE = Regex("^ {0,3}(```+|~~~+)\\s*([^`\\s]*).*$")

private val TABLE_DELIMITER = Regex(":?-{1,}:?")

/** Split only unescaped pipes. Keep every other backslash for the inline parser. */
private fun tableCells(line: String): List<String>? {
    val text = line.trim()
    if ('|' !in text) return null
    val cells = mutableListOf<String>()
    val cell = StringBuilder()
    var i = 0
    var lastWasPipe = false
    while (i < text.length) {
        val c = text[i++]
        lastWasPipe = false
        if (c == '\\' && i < text.length) {
            if (text[i] != '|') cell.append(c)
            cell.append(text[i++])
        } else if (c == '|') {
            if (i != 1) cells += cell.toString().trim()
            cell.clear()
            lastWasPipe = true
        } else cell.append(c)
    }
    if (!lastWasPipe) cells += cell.toString().trim()
    return cells.takeIf { it.isNotEmpty() }
}

private fun tableHeader(lines: List<String>, index: Int): List<String>? {
    val delimiter = lines.getOrNull(index + 1)?.let(::tableCells) ?: return null
    if (!delimiter.all(TABLE_DELIMITER::matches)) return null
    return tableCells(lines[index])?.takeIf { it.size == delimiter.size }
}

internal fun parseMarkdown(text: String): List<MdBlock> = parseBlocks(text.replace("\r\n", "\n").split('\n'))

private fun parseBlocks(lines: List<String>): List<MdBlock> {
    val blocks = mutableListOf<MdBlock>()
    val paragraph = mutableListOf<String>()
    fun flush() { if (paragraph.isNotEmpty()) { blocks += MdBlock.Paragraph(parseInline(paragraph.joinToString("\n"))); paragraph.clear() } }
    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val fence = FENCE.matchEntire(line)
        val header = tableHeader(lines, i)
        when {
            fence != null -> {
                flush()
                val marker = fence.groupValues[1]
                val body = mutableListOf<String>()
                i++
                while (i < lines.size && !lines[i].trimStart().let { it.startsWith(marker) && it.trim().all { c -> c == marker[0] } }) { body += lines[i]; i++ }
                blocks += MdBlock.Code(fence.groupValues[2].ifBlank { null }, body.joinToString("\n"))
            }
            header != null -> {
                flush()
                val rows = mutableListOf<List<List<MdInline>>>()
                i += 2
                while (i < lines.size) {
                    val cells = tableCells(lines[i]) ?: break
                    rows += header.indices.map { parseInline(cells.getOrNull(it).orEmpty()) }
                    i++
                }
                blocks += MdBlock.Table(header.map(::parseInline), rows)
                continue
            }
            line.isBlank() -> flush()
            HEADING.matches(line) -> {
                flush()
                val match = HEADING.matchEntire(line)!!
                blocks += MdBlock.Heading(match.groupValues[1].length, parseInline(match.groupValues[2]))
            }
            RULE.matches(line) -> { flush(); blocks += MdBlock.Rule }
            QUOTE.matches(line) -> {
                flush()
                val quoted = mutableListOf<String>()
                while (i < lines.size && QUOTE.matches(lines[i])) { quoted += QUOTE.matchEntire(lines[i])!!.groupValues[1]; i++ }
                blocks += MdBlock.Quote(parseBlocks(quoted))
                continue
            }
            LIST_ITEM.matches(line) -> {
                flush()
                val items = mutableListOf<MdListItem>()
                while (i < lines.size) {
                    val match = LIST_ITEM.matchEntire(lines[i])
                    if (match != null) {
                        val indent = match.groupValues[1].replace("\t", "    ").length
                        var body = match.groupValues[3]
                        val token = match.groupValues[2]
                        var marker = if (token[0].isDigit()) token.dropLast(1) + "." else if (indent >= 2) "◦" else "•"
                        when {
                            body.startsWith("[ ] ") -> { marker = "☐"; body = body.drop(4) }
                            body.startsWith("[x] ", ignoreCase = true) -> { marker = "☑"; body = body.drop(4) }
                        }
                        items += MdListItem(marker, (indent / 2).coerceAtMost(3), parseInline(body))
                    } else if (lines[i].isNotBlank() && lines[i].startsWith("  ") && items.isNotEmpty()) {
                        // An indented continuation line belongs to the previous item.
                        val last = items.removeAt(items.lastIndex)
                        items += last.copy(inlines = parseInline(inlineText(last.inlines) + "\n" + lines[i].trim()))
                    } else break
                    i++
                }
                blocks += MdBlock.ListBlock(items)
                continue
            }
            else -> paragraph += line
        }
        i++
    }
    flush()
    return blocks
}

private fun inlineText(inlines: List<MdInline>) = inlines.joinToString("") { it.text }

internal fun safeLink(url: String): String? {
    val trimmed = url.trim()
    val scheme = trimmed.substringBefore(':', "").lowercase()
    return trimmed.takeIf { scheme in setOf("http", "https", "mailto") && trimmed.length > scheme.length + 1 && trimmed.none { it.isWhitespace() } }
}

private val TRAILING_PUNCTUATION = ".,;:!?)'\""

internal fun parseInline(text: String): List<MdInline> {
    val out = mutableListOf<MdInline>()
    parseInlineInto(text, MdInline(""), out)
    // Merge neighbours that share a style so a plain paragraph is a single span.
    return out.fold(mutableListOf<MdInline>()) { acc, span ->
        val last = acc.lastOrNull()
        if (last != null && last.copy(text = "") == span.copy(text = "")) acc[acc.lastIndex] = last.copy(text = last.text + span.text) else if (span.text.isNotEmpty()) acc += span
        acc
    }
}

/** The web address that starts at [start], up to the next space and without the punctuation that ends the sentence around it. */
private fun addressAt(text: String, start: Int): String? {
    if (!text.startsWith("https://", start) && !text.startsWith("http://", start)) return null
    var end = start
    while (end < text.length && !text[end].isWhitespace() && text[end] != '<' && text[end] != '>') end++
    while (end > start && text[end - 1] in TRAILING_PUNCTUATION) end--
    return text.substring(start, end).takeIf { it.length > 8 && safeLink(it) != null }
}

/** Words as they were typed: no mark means anything, only a web address is a link. */
internal fun typedInline(text: String): List<MdInline> = buildList {
    var from = 0
    var i = text.indexOf("http")
    while (i >= 0) {
        val url = if (i > 0 && text[i - 1].isLetterOrDigit()) null else addressAt(text, i)
        if (url != null) {
            if (i > from) add(MdInline(text.substring(from, i)))
            add(MdInline(url, link = url))
            from = i + url.length
        }
        i = text.indexOf("http", if (url != null) from else i + 1)
    }
    if (from < text.length) add(MdInline(text.substring(from)))
}

private fun parseInlineInto(text: String, style: MdInline, out: MutableList<MdInline>) {
    val plain = StringBuilder()
    fun emit() { if (plain.isNotEmpty()) { out += style.copy(text = plain.toString()); plain.clear() } }
    fun wordChar(index: Int) = index in text.indices && text[index].isLetterOrDigit()
    var i = 0
    while (i < text.length) {
        val c = text[i]
        if (c == '\\' && i + 1 < text.length && !text[i + 1].isLetterOrDigit() && !text[i + 1].isWhitespace()) { plain.append(text[i + 1]); i += 2; continue }
        if (c == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) { emit(); out += style.copy(text = text.substring(i + 1, end), code = true, bold = false, italic = false, strike = false); i = end + 1; continue }
        }
        if (style.link == null && c == '[') {
            val close = text.indexOf("](", i + 1)
            val end = if (close > i) text.indexOf(')', close + 2) else -1
            val target = if (end > close) safeLink(text.substring(close + 2, end)) else null
            if (target != null) { emit(); parseInlineInto(text.substring(i + 1, close), style.copy(link = target), out); i = end + 1; continue }
        }
        if (style.link == null && !wordChar(i - 1)) {
            val url = addressAt(text, i)
            if (url != null) { emit(); out += style.copy(text = url, link = url); i += url.length; continue }
        }
        val pair = text.startsWith("**", i) || text.startsWith("__", i) || text.startsWith("~~", i)
        if (pair) {
            val marker = text.substring(i, i + 2)
            val end = text.indexOf(marker, i + 2)
            val boundary = marker != "__" || (!wordChar(i - 1) && !wordChar(end + 2))
            if (end > i + 2 && !text[i + 2].isWhitespace() && boundary) {
                emit()
                parseInlineInto(text.substring(i + 2, end), if (marker == "~~") style.copy(strike = true) else style.copy(bold = true), out)
                i = end + 2; continue
            }
        }
        if ((c == '*' || c == '_') && i + 1 < text.length && !text[i + 1].isWhitespace() && text[i + 1] != c && (c == '*' || !wordChar(i - 1))) {
            var end = text.indexOf(c, i + 1)
            while (end > 0 && (text[end - 1].isWhitespace() || (c == '_' && wordChar(end + 1)))) end = text.indexOf(c, end + 1)
            if (end > i + 1) { emit(); parseInlineInto(text.substring(i + 1, end), style.copy(italic = true), out); i = end + 1; continue }
        }
        plain.append(c); i++
    }
    emit()
}

/** Colours the renderer needs from the ground it stands on. */
internal data class MarkdownColors(val link: Color, val muted: Color, val inlineCode: Color, val codeBlock: Color, val line: Color)

@Composable internal fun defaultMarkdownColors() = with(MaterialTheme.colorScheme) {
    MarkdownColors(primary, onSurfaceVariant, surfaceContainer, surfaceContainerLow, outlineVariant)
}

private const val CODE = "code"

/** The characters beside inline code stand a little further off, so its ground ([drawCodeGrounds]) touches no neighbour. */
private val CODE_GAP = SpanStyle(letterSpacing = 8.sp)

internal fun annotate(inlines: List<MdInline>, colors: MarkdownColors): AnnotatedString = buildAnnotatedString {
    val first = inlines.firstOrNull()
    if (first?.code == true) pushStyle(ParagraphStyle(textIndent = TextIndent(firstLine = 5.sp)))
    inlines.forEach { span ->
        val style = SpanStyle(
            fontWeight = if (span.bold) FontWeight.SemiBold else null,
            fontStyle = if (span.italic) FontStyle.Italic else null,
            fontFamily = if (span.code) JetBrainsMono else null,
            fontSize = if (span.code) 0.875.em else TextUnit.Unspecified,
            textDecoration = if (span.strike) TextDecoration.LineThrough else null,
        )
        val start = length
        if (span.link != null) withLink(LinkAnnotation.Url(span.link, TextLinkStyles(SpanStyle(color = colors.link, textDecoration = TextDecoration.Underline)))) { withStyle(style) { append(span.text) } }
        else withStyle(style) { append(span.text) }
        if (span.code) addStringAnnotation(CODE, "", start, length)
    }
    val text = toAnnotatedString()
    text.getStringAnnotations(CODE, 0, text.length).forEach { code ->
        if (code.start > 0 && text[code.start - 1] != '\n') addStyle(CODE_GAP, code.start - 1, code.start)
        if (code.end < text.length && text[code.end] != '\n') addStyle(CODE_GAP, code.end, code.end + 1)
    }
}

/** A rounded ground behind each piece of inline code, line by line; a span background is always a hard rectangle. */
private fun DrawScope.drawCodeGrounds(layout: TextLayoutResult, codes: List<AnnotatedString.Range<String>>, color: Color) {
    val side = 4.dp.toPx()
    val corner = CornerRadius(4.dp.toPx())
    codes.forEach { code ->
        if (code.end > layout.layoutInput.text.length || code.end <= code.start) return@forEach
        for (line in layout.getLineForOffset(code.start)..layout.getLineForOffset(code.end - 1)) {
            val from = maxOf(code.start, layout.getLineStart(line))
            val to = minOf(code.end, layout.getLineEnd(line, visibleEnd = true))
            if (to <= from) continue
            val left = layout.getBoundingBox(from).left
            val right = layout.getBoundingBox(to - 1).right
            val height = layout.getLineBottom(line) - layout.getLineTop(line)
            val inset = (height * 0.1f).coerceAtLeast(1f)
            // Where the code runs over a line end its ground is cut straight, as in the console, and never leaves the text.
            clipRect(left = if (from > code.start) left else left - side, right = if (to < code.end) right else right + side) {
                drawRoundRect(color, Offset(left - side, layout.getLineTop(line) + inset), GeometrySize(right - left + 2 * side, height - 2 * inset), corner)
            }
        }
    }
}

/** Running text with its inline styles. */
@Composable private fun MdText(inlines: List<MdInline>, colors: MarkdownColors, style: TextStyle, modifier: Modifier = Modifier, color: Color = Color.Unspecified) {
    val text = remember(inlines, colors) { annotate(inlines, colors) }
    val codes = remember(text) { text.getStringAnnotations(CODE, 0, text.length) }
    var layout by remember { mutableStateOf<TextLayoutResult?>(null) }
    Text(text, if (codes.isEmpty()) modifier else modifier.drawBehind { layout?.let { drawCodeGrounds(it, codes, colors.inlineCode) } },
        color = color, style = style, onTextLayout = { if (codes.isNotEmpty()) layout = it })
}

/** Display agent Markdown as native text; HTML is never evaluated. */
@Composable internal fun ChatMarkdown(text: String, modifier: Modifier = Modifier, colors: MarkdownColors = defaultMarkdownColors()) {
    val blocks = remember(text) { parseMarkdown(text) }
    MdBlocks(blocks, colors, modifier)
}

/** An own message to an agent, letter by letter as it was typed. */
@Composable internal fun TypedText(text: String, modifier: Modifier = Modifier) {
    val inlines = remember(text) { typedInline(text) }
    MdText(inlines, defaultMarkdownColors(), MaterialTheme.typography.bodyLarge, modifier)
}

@Composable private fun MdBlocks(blocks: List<MdBlock>, colors: MarkdownColors, modifier: Modifier = Modifier) {
    Column(modifier, verticalArrangement = Arrangement.spacedBy(BLOCK_GAP)) {
        blocks.forEachIndexed { index, block -> MarkdownBlock(block, colors, first = index == 0) }
    }
}

@Composable internal fun MarkdownBlock(block: MdBlock, colors: MarkdownColors, first: Boolean) {
    val body = MaterialTheme.typography.bodyLarge
    when (block) {
        is MdBlock.Paragraph -> MdText(block.inlines, colors, body)
        // A message is not a document: its headings keep the size of the text and stand out by weight and air.
        is MdBlock.Heading -> MdText(block.inlines, colors, body.copy(fontWeight = FontWeight.SemiBold), Modifier.padding(top = if (first) 0.dp else Space.s2).semantics { heading() })
        is MdBlock.ListBlock -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) { block.items.forEach { MdItem(it, colors, body) } }
        is MdBlock.Table -> MdTable(block, colors)
        // The line is drawn: a box as high as the words would ask them for their height beforehand, which a table cannot say.
        is MdBlock.Quote -> CompositionLocalProvider(LocalContentColor provides colors.muted) {
            MdBlocks(block.blocks, colors, Modifier.drawBehind { drawRect(colors.line, size = GeometrySize(2.dp.toPx(), size.height)) }.padding(start = Space.s4 + Space.half))
        }
        is MdBlock.Code -> CodeBlock(block, colors)
        MdBlock.Rule -> RowDivider(Modifier.padding(vertical = Space.s2))
    }
}

/** One list item: a small round bullet, or its number, in the muted ink; the text keeps one edge over all its lines. */
@Composable private fun MdItem(item: MdListItem, colors: MarkdownColors, body: TextStyle) {
    Row(Modifier.padding(start = (item.depth * 20).dp)) {
        val bullet = item.marker == "•" || item.marker == "◦"
        val line = with(LocalDensity.current) { body.lineHeight.toDp() }
        if (bullet) Box(Modifier.width(22.dp).height(line).semantics { contentDescription = item.marker }, contentAlignment = Alignment.CenterStart) {
            val dot = Modifier.padding(start = Space.s1).size(5.dp)
            Box(if (item.marker == "•") dot.background(colors.muted, CircleShape) else dot.border(1.dp, colors.muted, CircleShape))
        } else Text(item.marker, Modifier.widthIn(min = 22.dp).padding(end = Space.s1), style = body.tabular, color = colors.muted)
        MdText(item.inlines, colors, body)
    }
}

/** A table takes the width its words need, up to the width there is; only what still does not fit scrolls sideways. */
@Composable private fun MdTable(block: MdBlock.Table, colors: MarkdownColors) {
    val cell = MaterialTheme.typography.bodyMedium
    val columns = block.header.size
    val rows = 1 + block.rows.size
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        val room = constraints.maxWidth
        Layout(
            content = {
                block.header.forEach { MdText(it, colors, cell.copy(fontWeight = FontWeight.Medium), color = colors.muted) }
                block.rows.forEach { row -> row.forEach { MdText(it, colors, cell) } }
                repeat(rows) { HorizontalDivider(color = colors.line) }
            },
            modifier = Modifier.horizontalScroll(rememberScrollState()),
        ) { measurables, _ ->
            val gap = 20.dp.roundToPx()
            val pad = Space.s2.roundToPx()
            val narrow = 140.dp.roundToPx()
            val cells = measurables.take(columns * rows)
            // A slanted last letter leans over the end of its word.
            val lean = Space.half.roundToPx()
            val widths = IntArray(columns) { column -> (0 until rows).maxOf { cells[it * columns + column].maxIntrinsicWidth(Constraints.Infinity) } + lean }
            var excess = widths.sum() + gap * (columns - 1) - room
            for (column in widths.indices.sortedByDescending { widths[it] }) {
                if (excess <= 0) break
                val next = (widths[column] - excess).coerceAtLeast(minOf(narrow, widths[column]))
                excess -= widths[column] - next
                widths[column] = next
            }
            val placed = cells.mapIndexed { index, it -> it.measure(Constraints(maxWidth = widths[index % columns])) }
            val heights = IntArray(rows) { row -> (0 until columns).maxOf { placed[row * columns + it].height } + 2 * pad }
            val total = widths.sum() + gap * (columns - 1)
            val lines = measurables.drop(columns * rows).map { it.measure(Constraints(minWidth = total, maxWidth = total)) }
            layout(total, heights.sum()) {
                var y = 0
                for (row in 0 until rows) {
                    var x = 0
                    for (column in 0 until columns) { placed[row * columns + column].placeRelative(x, y + pad); x += widths[column] + gap }
                    y += heights[row]
                    lines[row].placeRelative(0, y - lines[row].height)
                }
            }
        }
    }
}

@Composable private fun CodeBlock(block: MdBlock.Code, colors: MarkdownColors) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember(block.code) { mutableStateOf(false) }
    // The confirmation is momentary: after two seconds the button offers the copy again.
    LaunchedEffect(copied) { if (copied) { kotlinx.coroutines.delay(COPIED_MS); copied = false } }
    val copyLabel = stringResource(R.string.chat_copy_code)
    val code = MaterialTheme.typography.bodySmall.monospace.copy(lineHeight = 22.sp)
    Surface(shape = AppShape.Chip, color = colors.codeBlock, contentColor = MaterialTheme.colorScheme.onSurface, modifier = Modifier.fillMaxWidth()) {
        // The button has a line of its own, so it never covers the end of the first one; the finger gets the room around it.
        Column {
            Box(
                Modifier.align(Alignment.End).sizeIn(minWidth = Size.TouchMin, minHeight = Size.TouchMin)
                    .clickable(onClickLabel = copyLabel, role = Role.Button) {
                        scope.launch { clipboard.setClipEntry(ClipEntry(ClipData.newPlainText(copyLabel, block.code))); copied = true }
                    }.padding(horizontal = Space.s2),
                contentAlignment = Alignment.Center,
            ) {
                Surface(shape = AppShape.Small, color = AppTheme.status.control, contentColor = colors.muted, border = BorderStroke(1.dp, colors.line)) {
                    Text(stringResource(if (copied) R.string.chat_copied else R.string.chat_copy), Modifier.padding(horizontal = Space.s2 + Space.half, vertical = 6.dp),
                        style = MaterialTheme.typography.labelSmall.monospace)
                }
            }
            Text(block.code, Modifier.horizontalScroll(rememberScrollState()).padding(start = Space.s4, end = Space.s4, bottom = Space.s4), style = code, softWrap = false)
        }
    }
}

/** Between the blocks of one message. */
private val BLOCK_GAP = 10.dp

/** How long a "Copied" confirmation stays before the copy action returns. */
internal const val COPIED_MS = 2_000L
