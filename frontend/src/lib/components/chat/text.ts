/** The words of Iris Chat for what went wrong: reason codes of the status, error codes of an answer. */
import type { Message } from "#lib/api/chat.ts";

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
  auth_rejected: "The account's sign-in was rejected.",
  model_unavailable: "This model is not available.",
  invalid_input: "The model could not read this message.",
  timeout: "The answer took too long.",
  output_limit: "The answer reached its length limit.",
  provider_error: "The provider returned an error.",
};

/** What happened to an answer that did not finish, or null. */
export function ending(message: Pick<Message, "status" | "error">): string | null {
  if (message.status === "stopped") return "You stopped this answer.";
  if (message.status === "interrupted") return "This answer was interrupted before it finished.";
  if (message.status === "failed") return ERRORS[message.error?.code ?? ""] ?? message.error?.message ?? "This answer failed.";
  return null;
}
