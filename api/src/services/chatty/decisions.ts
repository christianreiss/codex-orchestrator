/**
 * The decision grammar shared by the Drizzle coordinator and the owner-runtime
 * actions: what a prepared action seals, when it parks, how a danger approval
 * is checked and what the receipts say. Both paths must call these helpers so
 * they cannot drift.
 */
import { ApiError, ConflictError } from '../../http/errors.js';
import { modelSafe } from './contracts.js';
import { present, type ChattyPreview, type Presentation } from './presentation.js';
import { later } from './store.js';
import type { ChattyTool } from './tools.js';

/** Sealed with every prepared action; the decision and receipt read it, never the event or the request. */
export interface SealedAction {
  args: Record<string, unknown>;
  before: unknown;
  preview?: ChattyPreview;
  done?: string[];
  proof?: string;
}
/** Danger confirmation is checked against the sealed preview; legacy rows recompute it from sealed data. */
export function sealedPreview(tool: ChattyTool | undefined, sealed: SealedAction): ChattyPreview | undefined {
  if (sealed.preview) return sealed.preview;
  return tool ? present(tool, sealed.args, sealed.before).preview : undefined;
}
export function assertConfirmText(preview: ChattyPreview | undefined, confirmText: string | undefined) {
  if (preview?.risk !== 'danger') return;
  if ((confirmText ?? '').trim() !== (preview.confirm_text ?? '').trim() || !preview.confirm_text)
    throw new ConflictError(
      `Type ${preview.confirm_text ?? 'the name'} exactly to confirm this change. Reload Chatty if this card has no field for it.`,
      'chatty_confirm_text',
    );
}
export interface DecisionExtra {
  confirm_text?: string;
  note?: string;
}
/** The tool message a declined change leaves for the one closing model step. */
export function rejectionMessage(title: string | undefined, note: string | undefined) {
  return {
    role: 'tool',
    content: {
      rejected: true,
      ...(title ? { change: title } : {}),
      ...(note ? { note } : {}),
      instruction:
        'The operator declined this change; nothing was executed. Acknowledge briefly, take the note into account and offer an alternative if useful. Do not call a tool in this reply.',
    },
  };
}
export const CLOSING_FALLBACK = 'Okay, I left it unchanged.';
export function rejectedReceipt(id: string, tool: string, preview: ChattyPreview | undefined, note: string | undefined) {
  return {
    id,
    tool,
    status: 'rejected',
    outcome: 'rejected',
    summary: [`Not carried out${preview ? `: ${preview.title}` : ''} — you declined it.`],
    ...(note ? { note } : {}),
  };
}


/** A danger diff parks the run even for a tool that would otherwise run directly. */
export function parksFor(tool: ChattyTool, shown: Presentation) {
  return tool.confirm || shown.preview.risk === 'danger';
}
export function actionEvent(id: string, tool: ChattyTool, args: Record<string, unknown>, shown: Presentation, parked: boolean) {
  return {
    id,
    tool: tool.name,
    description: tool.description,
    arguments: modelSafe(args),
    // Changed fields only; the complete snapshot stays sealed for the target check.
    before: shown.before,
    preview: shown.preview,
    status: parked ? 'pending' : 'approved',
    href: tool.href?.(args),
    expires_at: later(1800000),
  };
}
export function appliedReceipt(
  id: string,
  tool: ChattyTool,
  args: Record<string, unknown>,
  result: unknown,
  sealed: SealedAction,
) {
  return {
    id,
    tool: tool.name,
    status: 'succeeded',
    outcome: 'applied',
    summary: sealed.done ?? present(tool, args, sealed.before).done,
    result,
    href: tool.href?.(args),
  };
}
export function failureReason(error: unknown) {
  return error instanceof ApiError
    ? error.message
    : 'No change was committed. Read the current target before retrying.';
}
