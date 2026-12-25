// GENERATED from api/src/services/model-registry/data.ts — do not edit.
// Regenerate with `cd api && npm run models:generate`; the API contract test
// test/unit/contract/frontend-model-registry.test.ts fails while this file is stale.

/** Entitlement that opens an account-gated model (a Claude account marked CVP-verified opens `mythos`). */
export type ModelGate = "mythos";

/**
 * A picker choice: the stored model id and its label. `gate` marks an
 * account-gated model: offer it only while the API reports that gate open.
 */
export interface ModelOption {
  label: string;
  value: string;
  gate?: ModelGate;
}

export type ModelEngine = "codex" | "claude" | "grok" | "kimi";

/** Claude models the fleet offers, in picker order. */
export const CLAUDE_MODEL_OPTIONS: ModelOption[] = [
  { label: "Fable 5.2", value: "claude-fable-5-2" },
  { label: "Fable 5.1", value: "claude-fable-5-1" },
  { label: "Fable 5", value: "claude-fable-5" },
  { label: "Mythos 5.2", value: "claude-mythos-5-2", gate: "mythos" },
  { label: "Mythos 5.1", value: "claude-mythos-5-1", gate: "mythos" },
  { label: "Opus 5.6", value: "claude-opus-5-6" },
  { label: "Opus 5.5", value: "claude-opus-5-5" },
  { label: "Opus 5", value: "claude-opus-5" },
  { label: "Opus 4.8", value: "claude-opus-4-8" },
  { label: "Sonnet 5.6", value: "claude-sonnet-5-6" },
  { label: "Sonnet 5.5", value: "claude-sonnet-5-5" },
  { label: "Sonnet 5", value: "claude-sonnet-5" },
  { label: "Opus 4.7", value: "claude-opus-4-7" },
  { label: "Sonnet 4.6", value: "claude-sonnet-4-6" },
  { label: "Haiku 5.5", value: "claude-haiku-5-5" },
  { label: "Opus 4.6", value: "claude-opus-4-6" },
  { label: "Haiku 4.5", value: "claude-haiku-4-5-20251001" },
];

/** Codex models the fleet offers, in picker order. */
export const CODEX_MODELS: ModelOption[] = [
  { label: "GPT-6.2 Sol", value: "gpt-6.2-sol" },
  { label: "GPT-6.1 Sol", value: "gpt-6.1-sol" },
  { label: "GPT-6.1 Terra", value: "gpt-6.1-terra" },
  { label: "GPT-6.1 Luna (unverified)", value: "gpt-6.1-luna" },
  { label: "GPT-6.3 Astra", value: "gpt-6.3-astra" },
  { label: "GPT-6.2 Astra", value: "gpt-6.2-astra" },
  { label: "GPT-6 Astra", value: "gpt-6-astra" },
  { label: "GPT-6 Sol", value: "gpt-6-sol" },
  { label: "GPT-6 Luna", value: "gpt-6-luna" },
  { label: "GPT-5.6 Luna", value: "gpt-5.6-luna" },
];

/** Grok Build subscription models the fleet offers, in picker order. */
export const GROK_MODEL_OPTIONS: ModelOption[] = [
  { label: "Grok 4.7", value: "grok-4.7" },
  { label: "Grok 4.7 Fast", value: "grok-4.7-build-fast" },
  { label: "Grok 4.6", value: "grok-4.6" },
  { label: "Grok 4.5", value: "grok-4.5" },
];

/** Kimi Code models the fleet offers. */
export const KIMI_MODEL_OPTIONS: ModelOption[] = [
  { label: "K3.1 Pro", value: "k3.1-pro" },
  { label: "K3.1 Pro HighSpeed", value: "k3.1-pro-highspeed" },
  { label: "K3.2 Flash", value: "k3.2-flash" },
  { label: "Kimi for Coding", value: "kimi-for-coding" },
  { label: "Kimi for Coding HighSpeed", value: "kimi-for-coding-highspeed" },
];

/** Fleet default model per engine (new configs, empty gateway requests). */
export const DEFAULT_MODELS: Record<ModelEngine, string> = {
  codex: "gpt-6-astra",
  claude: "claude-sonnet-5",
  grok: "grok-4.7",
  kimi: "k3.1-pro",
};

/** Persisted native efforts per model. */
export const MODEL_EFFORTS: Record<ModelEngine, Record<string, string[]>> = {
  codex: {
    "gpt-6.2-sol": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6.1-sol": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6.1-terra": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6.1-luna": ["low","medium","high","xhigh","max"],
    "gpt-6.3-astra": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6.2-astra": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6-astra": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6-sol": ["low","medium","high","xhigh","max","ultra"],
    "gpt-6-luna": ["low","medium","high","xhigh","max"],
    "gpt-5.6-luna": ["low","medium","high","xhigh","max"],
  },
  claude: {
    "claude-fable-5-2": ["low","medium","high","xhigh"],
    "claude-fable-5-1": ["low","medium","high","xhigh"],
    "claude-fable-5": ["low","medium","high","xhigh"],
    "claude-mythos-5-2": ["low","medium","high","xhigh"],
    "claude-mythos-5-1": ["low","medium","high","xhigh"],
    "claude-opus-5-6": ["low","medium","high","xhigh"],
    "claude-opus-5-5": ["low","medium","high","xhigh"],
    "claude-opus-5": ["low","medium","high","xhigh"],
    "claude-opus-4-8": ["low","medium","high","xhigh"],
    "claude-sonnet-5-6": ["low","medium","high","xhigh"],
    "claude-sonnet-5-5": ["low","medium","high","xhigh"],
    "claude-sonnet-5": ["low","medium","high","xhigh"],
    "claude-opus-4-7": ["low","medium","high","xhigh"],
    "claude-sonnet-4-6": ["low","medium","high"],
    "claude-haiku-5-5": ["low","medium","high","xhigh"],
    "claude-opus-4-6": ["low","medium","high"],
    "claude-haiku-4-5-20251001": [],
  },
  grok: {
    "grok-4.7": ["low","medium","high","xhigh"],
    "grok-4.7-build-fast": ["low","medium","high","xhigh"],
    "grok-4.6": ["low","medium","high","xhigh"],
    "grok-4.5": ["low","medium","high"],
  },
  kimi: {
    "k3.1-pro": ["low","high","max"],
    "k3.1-pro-highspeed": ["low","high","max"],
    "k3.2-flash": ["low","high","max"],
    "kimi-for-coding": ["low","high","max"],
    "kimi-for-coding-highspeed": [],
  },
};

/** Oldest native CLI that offers a model; absent means no documented floor. */
export const MODEL_MIN_CLI_VERSIONS: Record<ModelEngine, Record<string, string>> = {
  codex: {
    "gpt-6.2-sol": "0.166.0",
    "gpt-6.1-terra": "0.159.0",
    "gpt-6.3-astra": "0.177.1",
    "gpt-6.2-astra": "0.166.0",
  },
  claude: {
    "claude-fable-5-2": "2.1.321",
    "claude-fable-5-1": "2.1.257",
    "claude-mythos-5-2": "2.1.347",
    "claude-mythos-5-1": "2.1.347",
    "claude-opus-5-6": "2.1.354",
    "claude-opus-5-5": "2.1.280",
    "claude-sonnet-5-6": "2.1.354",
    "claude-sonnet-5-5": "2.1.284",
    "claude-haiku-5-5": "2.1.293",
  },
  grok: {},
  kimi: {
    "k3.1-pro": "2.5.3",
    "k3.1-pro-highspeed": "2.5.3",
    "k3.2-flash": "2.5.3",
    "kimi-for-coding": "2.5.3",
    "kimi-for-coding-highspeed": "2.5.3",
  },
};
