package io.uggs.orchestrator.chat.data

/** Which engine, model and effort answer: the first stored choice the server still offers. */
data class Chosen(val engine: ChatEngine, val model: ChatModel)

fun List<ChatEngine>.find(selection: Selection?): Chosen? {
    val engine = firstOrNull { it.engine == selection?.engine } ?: return null
    val model = engine.models.firstOrNull { it.id == selection?.model } ?: return null
    return Chosen(engine, model)
}

private fun List<ChatEngine>.fit(selection: Selection?): Selection? {
    val found = find(selection)?.takeIf { it.engine.available } ?: return null
    return Selection(found.engine.engine, found.model.id, selection?.effort?.takeIf { it in found.model.efforts } ?: found.model.defaultEffort)
}

fun resolveSelection(status: ChatStatus, vararg wanted: Selection?): Selection? {
    for (selection in wanted.toList() + status.default) status.engines.fit(selection)?.let { return it }
    val engine = status.engines.firstOrNull { it.available && it.models.isNotEmpty() } ?: return null
    return engine.models.first().let { Selection(engine.engine, it.id, it.defaultEffort) }
}

/** The same choice with another model; the effort stays where the model has it. */
fun Selection?.with(engine: ChatEngine, model: ChatModel) = Selection(engine.engine, model.id, this?.effort?.takeIf { it in model.efforts } ?: model.defaultEffort)
