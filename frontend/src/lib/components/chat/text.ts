/** The words of Iris Chat for what went wrong: reason codes of the status, error codes of an answer. */
import type { ChatModule, Message } from "#lib/api/chat.ts";
import { resetDay } from "#lib/components/provider-keys/provider-key-model.ts";

export const REASONS: Record<string, string> = {
  disabled: "Chat is off.",
  no_engine: "No engine is switched on.",
  runner_unreachable: "The chat runner cannot be reached.",
  no_account: "No account can answer.",
  no_model: "No model is available.",
};
export const reasonText = (reason: string | null) => (reason && REASONS[reason]) || "Chat cannot answer right now.";

const ERRORS: Record<string, string> = {
  usage_limit: "The account reached its usage limit.",
  credit_used_up: "The API credit ran out. Retry to continue on the subscription.",
  auth_rejected: "The account's sign-in was rejected.",
  model_unavailable: "This model is not available.",
  invalid_input: "The model could not read this message.",
  timeout: "The answer took too long.",
  output_limit: "The answer reached its length limit.",
  provider_error: "The provider returned an error.",
};

/** What the switch "Use API credit first" does right now. */
export function creditText({ credit, credit_state: state, credit_renews_at: renews }: Pick<ChatModule, "credit" | "credit_state" | "credit_renews_at">): string {
  if (state === "none") return "No Anthropic key has a monthly credit. Set one under Provider keys.";
  if (state === "used_up") return `The credit is used up${renews ? ` and renews on ${resetDay(renews)}` : ""}. Until then the subscription answers.`;
  if (!credit) return "The subscription answers. The monthly credit of your Anthropic keys is not used here.";
  if (state === "paused") return "Anthropic is refusing the keys for a moment, so the subscription answers.";
  return "Claude answers from the monthly credit of your Anthropic keys, then from the subscription.";
}

/** What happened to an answer that did not finish, or null. */
export function ending(message: Pick<Message, "status" | "error">): string | null {
  if (message.status === "stopped") return "You stopped this answer.";
  if (message.status === "interrupted") return "This answer was interrupted before it finished.";
  if (message.status === "failed") return ERRORS[message.error?.code ?? ""] ?? message.error?.message ?? "This answer failed.";
  return null;
}
