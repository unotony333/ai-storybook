// app/lib/provider-server.ts
import "server-only";
import { ProviderSettings } from "./provider";
import { isAITimeout } from "./ai-call";

// Ranked preference of free OpenRouter models. The picker tries these first
// (when /v1/models still lists them and they support JSON mode), then any
// other free model that does. IDs change over time; stale entries are skipped.
// Only fast, non-reasoning models: a reasoning model "thinks" before writing
// and easily blows the route's ~55s budget for a 5-page story.
const PREFERRED_FREE_MODELS = [
  "google/gemini-2.0-flash-exp:free",
  "meta-llama/llama-3.3-70b-instruct:free",
  "mistralai/mistral-small-3.2-24b-instruct:free",
  "google/gemma-3-27b-it:free",
  "qwen/qwen-2.5-72b-instruct:free",
  "deepseek/deepseek-chat-v3-0324:free",
];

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
}

export type DefaultProviderResult =
  | { provider: ProviderSettings }
  | { error: string };

let cached: ProviderSettings | null = null;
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
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function isFreeJSONModel(m: OpenRouterModel): boolean {
  if (m.pricing?.prompt !== "0" || m.pricing?.completion !== "0") return false;
  // The default provider uses response_format: json_object. If OpenRouter
  // tells us what a model supports, skip those that can't take it.
  if (Array.isArray(m.supported_parameters)) {
    return m.supported_parameters.includes("response_format");
  }
  return true;
}

// OpenRouter lists "reasoning" / "include_reasoning" for thinking models.
function isReasoningModel(m: OpenRouterModel): boolean {
  const p = m.supported_parameters ?? [];
  return p.includes("reasoning") || p.includes("include_reasoning");
}

export function orderCandidates(models: OpenRouterModel[]): string[] {
  const usable = models.filter(isFreeJSONModel);
  // Fallback order: non-reasoning models first, reasoning ones only as a last
  // resort (stable sort keeps OpenRouter's order within each group).
  const ids = [
    ...usable.filter((m) => !isReasoningModel(m)),
    ...usable.filter(isReasoningModel),
  ].map((m) => m.id);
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

// Call when a request on the auto-picked default model failed in a way that
// suggests the model itself is the problem, so the next request picks again
// instead of reusing it for the life of the instance.
export function reportDefaultProviderFailure(model: string, e: unknown): void {
  if (process.env.OPENROUTER_DEFAULT_MODEL) return; // pinned on purpose
  if (cached?.model !== model) return;
  const status = (e as { status?: number })?.status;
  const modelProblem =
    status === 404 ||
    status === 429 ||
    isAITimeout(e) ||
    (e instanceof Error && e.message === "AI 回傳空內容");
  if (modelProblem) {
    console.log(`[provider-server] dropping default model ${model} after failure`);
    cached = null;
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
  };
}
