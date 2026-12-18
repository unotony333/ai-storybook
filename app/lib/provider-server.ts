// app/lib/provider-server.ts
import "server-only";
import { ProviderSettings } from "./provider";
import { isAITimeout } from "./ai-call";

// Ranked preference of free OpenRouter models. The picker tries these first
// (when /v1/models still lists them and they support JSON mode), then any
// other free model that does. IDs change over time; stale entries are skipped.
// Ranked by real 5-page story runs through the app's prompt (2026-12):
// gemma-4-31b finished in ~18-19s; gemma-4-26b is the same family but was
// often rate-limited; nemotron-3.5-super-vl is fast (~11s) but sometimes
// returns malformed JSON, so it is last.
const PREFERRED_FREE_MODELS = [
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3.5-super-vl:free",
];

// Nearly every free model is a reasoning model, and with thinking on they
// often outlast the route's ~55s budget. Ask OpenRouter to turn it off, in
// the ping too: models that can't ("Reasoning is mandatory") then fail the
// ping and are skipped.
const DEFAULT_EXTRA_BODY = { reasoning: { enabled: false } };

const MAX_CANDIDATES = 8;
const MODELS_FETCH_TIMEOUT_MS = 5_000;
const PING_TIMEOUT_MS = 5_000;
// Upper bound for the whole pick, so a cold request still leaves most of the
// route's maxDuration for the actual generation.
const PICK_BUDGET_MS = 15_000;

interface OpenRouterModel {
  id: string;
  pricing?: { prompt?: string; completion?: string };
  supported_parameters?: string[];
  architecture?: { output_modalities?: string[] };
}

export type DefaultProviderResult =
  | { provider: ProviderSettings }
  | { error: string };

// A model that just failed is skipped by the picker for a while: a 1-token
// ping can pass while real requests to the same model still get 429.
const FAILURE_COOLDOWN_MS = 5 * 60_000;
// Retry on another model only if this much of the route budget is unused.
const RETRY_IF_ELAPSED_UNDER_MS = 20_000;

let cached: ProviderSettings | null = null;
const coolingDown = new Map<string, number>(); // model id -> until (ms)

function isCoolingDown(id: string): boolean {
  const until = coolingDown.get(id);
  if (until === undefined) return false;
  if (until > Date.now()) return true;
  coolingDown.delete(id);
  return false;
}
let inFlight: Promise<ProviderSettings | null> | null = null;

async function pingModel(apiKey: string, modelId: string, timeoutMs: number): Promise<boolean> {
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "ok" }],
        max_tokens: 1,
        ...DEFAULT_EXTRA_BODY,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function isFreeJSONModel(m: OpenRouterModel): boolean {
  // "~vendor/name-latest" aliases point at a moving target, and routers like
  // "openrouter/free" pick a random model each call: neither has a stable
  // speed. (~recursive/flint-latest passed the ping, then timed out at 55s.)
  if (m.id.startsWith("~") || m.id.startsWith("openrouter/")) return false;
  if (m.pricing?.prompt !== "0" || m.pricing?.completion !== "0") return false;
  // Text-only output: skips e.g. free music models that also list text.
  const out = m.architecture?.output_modalities;
  if (out && !(out.length === 1 && out[0] === "text")) return false;
  // The default provider uses response_format: json_object. If OpenRouter
  // tells us what a model supports, skip those that can't take it.
  if (Array.isArray(m.supported_parameters)) {
    return m.supported_parameters.includes("response_format");
  }
  return true;
}

export function orderCandidates(models: OpenRouterModel[]): string[] {
  const ids = models
    .filter(isFreeJSONModel)
    .map((m) => m.id)
    .filter((id) => !isCoolingDown(id));
  const available = new Set(ids);
  const ordered = PREFERRED_FREE_MODELS.filter((id) => available.has(id));
  for (const id of ids) {
    if (ordered.length >= MAX_CANDIDATES) break;
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

async function pickFreeModel(apiKey: string): Promise<string | null> {
  const deadline = Date.now() + PICK_BUDGET_MS;
  const res = await fetch("https://openrouter.ai/api/v1/models", {
    signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { data: OpenRouterModel[] };
  const candidates = orderCandidates(data.data ?? []);

  // Ping one at a time in preference order and stop at the first that works:
  // every ping spends free-tier quota, so don't fire them all at once.
  for (const id of candidates) {
    const left = deadline - Date.now();
    if (left < 1_000) break;
    if (await pingModel(apiKey, id, Math.min(PING_TIMEOUT_MS, left))) return id;
    console.log(`[provider-server] ${id} unavailable`);
  }
  return null;
}

export async function getDefaultProvider(): Promise<DefaultProviderResult> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return { error: "請點右上角設定 AI 供應商" };
  if (cached) return { provider: cached };

  const override = process.env.OPENROUTER_DEFAULT_MODEL;
  if (override) {
    cached = buildProvider(apiKey, override);
    return { provider: cached };
  }

  if (!inFlight) {
    inFlight = (async () => {
      try {
        const model = await pickFreeModel(apiKey);
        if (!model) return null;
        console.log(`[provider-server] selected default model: ${model}`);
        cached = buildProvider(apiKey, model);
        return cached;
      } catch (e) {
        console.error("[provider-server] pickFreeModel failed:", e);
        return null;
      } finally {
        inFlight = null;
      }
    })();
  }
  const provider = await inFlight;
  return provider
    ? { provider }
    : { error: "目前沒有可用的免費模型（可能額度用完或服務忙碌），請稍後再試，或在右上角設定自己的 AI 供應商。" };
}

// Call when a request on the auto-picked default model failed, so the next
// request picks again instead of reusing it for the life of the instance.
// Inputs are validated before the call, so any failure here (rate limit,
// timeout, wrong JSON shape, ...) points at the model. A ping is far cheaper
// than repeating the failure.
export function reportDefaultProviderFailure(model: string, e: unknown): void {
  if (process.env.OPENROUTER_DEFAULT_MODEL) return; // pinned on purpose
  if (cached?.model !== model) return;
  const reason = isAITimeout(e) ? "timeout" : e instanceof Error ? e.message : String(e);
  console.log(`[provider-server] dropping default model ${model} after failure: ${reason}`);
  cached = null;
  coolingDown.set(model, Date.now() + FAILURE_COOLDOWN_MS);
}

export class NoDefaultProviderError extends Error {}

/**
 * Run `fn` on the server's default provider. If it fails on the model without
 * timing out (rate limit, bad or empty output, ...) and there is still time,
 * pick another model and try once more, so the user does not have to press
 * the button again.
 * Throws NoDefaultProviderError when there is no default provider to use.
 */
export async function withDefaultProvider<T>(
  startedAt: number,
  fn: (provider: ProviderSettings) => Promise<T>,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const def = await getDefaultProvider();
    if ("error" in def) throw new NoDefaultProviderError(def.error);
    try {
      return await fn(def.provider);
    } catch (e) {
      reportDefaultProviderFailure(def.provider.model, e);
      // A timeout has used up the budget; anything else (429, bad JSON,
      // empty pages, ...) usually fails fast and another model may work.
      const canRetry =
        attempt === 0 &&
        !isAITimeout(e) &&
        !process.env.OPENROUTER_DEFAULT_MODEL &&
        Date.now() - startedAt < RETRY_IF_ELAPSED_UNDER_MS;
      if (!canRetry) throw e;
      console.log(`[provider-server] retrying on another model`);
    }
  }
}

function buildProvider(apiKey: string, model: string): ProviderSettings {
  return {
    id: "openrouter",
    name: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    apiKey,
    model,
    isLocal: false,
    structuredOutput: "json_object",
    extraBody: DEFAULT_EXTRA_BODY,
  };
}
