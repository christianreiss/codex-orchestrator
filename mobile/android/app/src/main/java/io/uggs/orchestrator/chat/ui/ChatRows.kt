package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.WebHit
import io.uggs.orchestrator.feature.conversation.markdown.MdBlock
import io.uggs.orchestrator.feature.conversation.markdown.parseMarkdown

/**
 * A conversation cut into the rows of its list: a long answer is many rows, so only what is on the screen is laid out, and
 * while it is written only its last row changes. Built off the main thread.
 */
@Immutable
internal sealed interface ChatRow {
    val key: String
    val message: Message

    data class Question(override val message: Message) : ChatRow { override val key get() = message.id }
    data class FromAgent(override val message: Message, val blocks: List<MdBlock>, val folded: List<MdBlock>?) : ChatRow { override val key get() = message.id }
    data class Words(override val message: Message, val part: Int, val at: Int, val block: MdBlock, val first: Boolean) : ChatRow { override val key get() = "${message.id}:$part:$at" }
    data class Thinking(override val message: Message, val part: Int, val text: String, val live: Boolean) : ChatRow { override val key get() = "${message.id}:$part" }
    data class Search(override val message: Message, val part: Int, val search: Part.Search) : ChatRow { override val key get() = "${message.id}:$part" }
    data class Tool(override val message: Message, val part: Int, val tool: Part.Tool, val live: Boolean) : ChatRow { override val key get() = "${message.id}:$part" }
    data class Programs(override val message: Message, val part: Int, val runs: List<Part.Code>) : ChatRow { override val key get() = "${message.id}:$part" }
    data class Files(override val message: Message, val part: Int, val files: List<FileRef>) : ChatRow { override val key get() = "${message.id}:$part" }
    data class Document(override val message: Message, val part: Int, val document: Part.Document) : ChatRow { override val key get() = "${message.id}:$part" }
    data class Card(override val message: Message, val part: Int, val card: Part.Action) : ChatRow { override val key get() = "${message.id}:card:${card.action.id}" }
    data class Research(override val message: Message, val part: Int, val research: Part.Research) : ChatRow { override val key get() = "${message.id}:$part" }
    /** An answer that has begun and holds nothing yet. */
    data class Working(override val message: Message) : ChatRow { override val key get() = "${message.id}:working" }
    /** Under an answer: its sources, how it ended, what can be done with it. */
    data class Foot(override val message: Message, val sources: List<WebHit>, val files: Int, val last: Boolean) : ChatRow { override val key get() = "${message.id}:foot" }
}

/** Parsing the same words again costs nothing: an answer that grows keeps all of its text parts but the last. */
internal class MarkdownMemory {
    private val known = object : LinkedHashMap<String, List<MdBlock>>(64, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, List<MdBlock>>?) = size > 200
    }
    @Synchronized fun blocks(text: String): List<MdBlock> = known.getOrPut(text) { parseMarkdown(text) }
}

internal fun chatRows(messages: List<Message>, memory: MarkdownMemory): List<ChatRow> = buildList {
    messages.forEachIndexed { index, message ->
        when (message.role) {
            "user" -> add(ChatRow.Question(message))
            "agent" -> message.text.let { text -> add(ChatRow.FromAgent(message, memory.blocks(text), folded(text)?.let(memory::blocks))) }
            else -> answer(message, index == messages.lastIndex, memory)
        }
    }
}

private fun MutableList<ChatRow>.answer(message: Message, last: Boolean, memory: MarkdownMemory) {
    val running = message.running
    var i = 0
    while (i < message.parts.size) {
        val end = message.parts.lastIndex
        when (val part = message.parts[i]) {
            is Part.Text -> {
                // What is still being written is parsed for itself; its half a table or list is not worth remembering.
                val blocks = if (running && i == end) parseMarkdown(part.text) else memory.blocks(part.text)
                blocks.forEachIndexed { at, block -> add(ChatRow.Words(message, i, at, block, at == 0)) }
            }
            is Part.Thinking -> if (part.text.isNotBlank()) add(ChatRow.Thinking(message, i, part.text, running && i == end))
            is Part.Search -> add(ChatRow.Search(message, i, part))
            is Part.Tool -> add(ChatRow.Tool(message, i, part, running && part.state == "running"))
            is Part.Action -> add(ChatRow.Card(message, i, part))
            is Part.Document -> add(ChatRow.Document(message, i, part))
            is Part.Research -> add(ChatRow.Research(message, i, part))
            // Programs that ran one after another are one line, files that came together one set of cards.
            is Part.Code -> {
                val runs = message.parts.drop(i).takeWhile { it is Part.Code }.map { it as Part.Code }
                add(ChatRow.Programs(message, i, runs)); i += runs.size - 1
            }
            is Part.File -> {
                val files = message.parts.drop(i).takeWhile { it is Part.File }.map { (it as Part.File).file }
                add(ChatRow.Files(message, i, files)); i += files.size - 1
            }
            Part.Unknown -> Unit
        }
        i++
    }
    if (running && message.parts.none { it !is Part.Thinking || it.text.isNotBlank() }) add(ChatRow.Working(message))
    if (!running) add(ChatRow.Foot(message, sources(message), message.parts.count { it is Part.File }, last))
}

private fun sources(message: Message): List<WebHit> = message.parts.filterIsInstance<Part.Search>().flatMap { it.results }.distinctBy { it.url }

private const val FOLD_AT = 1200
/** The start of a long text, cut at a line or word end; null when it is short enough to show whole. */
internal fun folded(text: String, limit: Int = FOLD_AT): String? {
    // A few characters more are not worth a button.
    if (text.length <= limit + 200) return null
    val head = text.take(limit)
    val line = head.lastIndexOf('\n')
    val word = head.lastIndexOf(' ')
    return head.take(if (line > limit / 2) line else if (word > limit / 2) word else limit).trimEnd() + " …"
}

/** Every file of the conversation, the newest first, each once. */
internal fun conversationFiles(messages: List<Message>): List<FileRef> {
    val found = LinkedHashMap<String, FileRef>()
    for (message in messages) {
        message.files.forEach { found.remove(it.id); found[it.id] = it }
        message.parts.forEach { if (it is Part.File) { found.remove(it.file.id); found[it.file.id] = it.file } }
    }
    return found.values.reversed()
}

/** Where a message stands among its alternatives; null when there is only one. */
internal data class Branch(val position: Int, val total: Int, val previous: String?, val next: String?)
internal fun branchOf(message: Message): Branch? {
    val at = message.siblings.indexOf(message.id)
    if (message.siblings.size < 2 || at < 0) return null
    return Branch(at + 1, message.siblings.size, message.siblings.getOrNull(at - 1), message.siblings.getOrNull(at + 1))
}
