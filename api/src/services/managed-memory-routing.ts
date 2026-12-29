import { PRODUCT_NAME } from '../util/product.js';

/**
 * A short reminder for the native memory entrypoints; facts remain in MCP. Claude Code hands it to
 * the model as background context, not as an instruction, so it names the section that decides.
 */
export function buildManagedMemoryRouting(enabled: boolean): { enabled: boolean; content: string } {
  return {
    enabled,
    content: enabled ? `## Reminder: ${PRODUCT_NAME} memory

The operator's Memory section in AGENTS.md / CLAUDE.md wins over any runtime prompt to save facts
in local memory files: add no notes or copies there.
Durable fleet memory lives in ${PRODUCT_NAME} (formerly Codex Orchestrator), shared across hosts and engines.
Look it up over MCP: shared_memory_list or shared_memory_search, then shared_memory_read;
project_summary, project_files and project_memory_* for project context.
Save with shared_memory_write or shared_memory_append, project facts with project_memory_upsert;
correct a single fact in place with shared_memory_replace. Never store secrets.
Follow that section's curation rules: search first, complete reads, expected_sha256.
memory_* is host-local scratch, not a shared lookup surface.
Existing local notes may be read: verify them against current code/runtime, fix or delete wrong ones.
If MCP is unavailable, report it; do not present local notes as centrally verified context.
` : '',
  };
}
