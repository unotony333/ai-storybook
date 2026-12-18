// app/lib/provider-server.ts
import "server-only";
import { ProviderSettings } from "./provider";
import { isAITimeout } from "./ai-call";

// There is no hard-coded model list: free models come and go too often (a
// list written in 2026-05 had no live entry by 2026-12). The picker reads the
// free models from /v1/models and ranks them by OpenRouter's own live stats
// for the last 30 minutes from each model's /endpoints: uptime and expected
// speed filter, request count orders (most used first). Those are metadata
// calls and spend no free-tier quota.

// Nearly every free model is a reasoning model, and with thinking on they
// often outlast the route's ~55s budget. Ask OpenRouter to turn it off. Some
// models refuse ("Reasoning is mandatory"); those are used with thinking on,
// and the speed ranking below already drops the ones that are too slow.
const REASONING_OFF = { reasoning: { enabled: false } };

// Rough completion size of a 5-page story with reasoning off (~750 tokens
// measured), used to turn latency + throughput into an expected duration.
const EXPECTED_STORY_TOKENS = 1_000;
// Skip models expected to need more than this: the route has ~55s in all.
const MAX_EXPECTED_SECONDS = 40;
// Skip endpoints that were up less than this share of the last 30 minutes.
const MIN_UPTIME_30M = 80;
const MAX_STATS_LOOKUPS = 15;
const STATS_TIMEOUT_MS = 4_000;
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

export interface EndpointStats {
  uptime_last_30m?: number | null;
  latency_last_30m?: { p50?: number | null } | null; // ms to first token
  throughput_last_30m?: { p50?: number | null } | null; // tokens per second
  perf_last_30m_by_workload?: {
    text_generation?: { request_count?: number | null } | null;
  } | null;
}

/** Requests served in the last 30 minutes by endpoints that are mostly up. */
export function recentRequests(endpoints: EndpointStats[]): number {
  let total = 0;
  for (const e of endpoints) {
    if ((e.uptime_last_30m ?? 100) < MIN_UPTIME_30M) continue;
    total += e.perf_last_30m_by_workload?.text_generation?.request_count ?? 0;
  }
  return total;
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

type PingResult = "ok" | "ok-reasoning-on" | "fail";

async function postPing(
  apiKey: string,
  modelId: string,
  extra: Record<string, unknown>,
  timeoutMs: number,
): Promise<Response | null> {
  try {
    return await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: modelId,
        messages: [{ role: "user", content: "ok" }],
        max_tokens: 1,
        ...extra,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return null;
  }
}

async function pingModel(apiKey: string, modelId: string, deadline: number): Promise<PingResult> {
  const timeout = () => Math.min(PING_TIMEOUT_MS, deadline - Date.now());
  const off = await postPing(apiKey, modelId, REASONING_OFF, timeout());
  if (off?.ok) return "ok";
  if (off?.status !== 400 || timeout() < 1_000) return "fail";
  const body = await off.text().catch(() => "");
  if (!/reasoning is mandatory/i.test(body)) return "fail";
  const on = await postPing(apiKey, modelId, {}, timeout());
  return on?.ok ? "ok-reasoning-on" : "fail";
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

/** Free JSON-capable text models, in OpenRouter's order, minus cooling-down ones. */
export function filterCandidates(models: OpenRouterModel[]): string[] {
  return models
    .filter(isFreeJSONModel)
    .map((m) => m.id)
    .filter((id) => !isCoolingDown(id));
}

/**
 * Expected seconds for a story on the best endpoint of a model, from
 * OpenRouter's live stats. null when there are no stats to judge by;
 * Infinity when every endpoint is mostly down.
 */
export function expectedSeconds(endpoints: EndpointStats[]): number | null {
  let best: number | null = null;
  let sawStats = false;
  for (const e of endpoints) {
    const latency = e.latency_last_30m?.p50;
    const throughput = e.throughput_last_30m?.p50;
    if (!latency || !throughput) continue;
    sawStats = true;
    if ((e.uptime_last_30m ?? 100) < MIN_UPTIME_30M) continue;
    const s = latency / 1000 + EXPECTED_STORY_TOKENS / throughput;
    if (best === null || s < best) best = s;
  }
  if (best !== null) return best;
  return sawStats ? Infinity : null;
}

export interface RankedCandidate {
  id: string;
  seconds: number | null;
  requests: number;
}

/**
 * Drop models expected to be too slow or mostly down, then put the most used
 * first: heavy traffic means the host has capacity and the model is known to
 * work for many apps. Expected speed breaks ties. Models without stats keep
 * OpenRouter's order after the measured ones.
 */
export function rankCandidates(
  ids: string[],
  stats: Map<string, EndpointStats[] | null>,
): RankedCandidate[] {
  const measured: (RankedCandidate & { seconds: number })[] = [];
  const unknown: RankedCandidate[] = [];
  for (const id of ids) {
    const eps = stats.get(id);
    const seconds = eps ? expectedSeconds(eps) : null;
    if (seconds === null) unknown.push({ id, seconds: null, requests: 0 });
    else if (seconds <= MAX_EXPECTED_SECONDS) {
      measured.push({ id, seconds, requests: recentRequests(eps!) });
    }
  }
  measured.sort((a, b) => b.requests - a.requests || a.seconds - b.seconds);
  return [...measured, ...unknown].slice(0, MAX_CANDIDATES);
}

async function fetchEndpointStats(id: string): Promise<EndpointStats[] | null> {
  try {
    const res = await fetch(`https://openrouter.ai/api/v1/models/${id}/endpoints`, {
      signal: AbortSignal.timeout(STATS_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { data?: { endpoints?: EndpointStats[] } };
    return data.data?.endpoints ?? null;
  } catch {
    return null;
  }
}

interface PickedModel {
  model: string;
  structuredOutput: ProviderSettings["structuredOutput"];
  extraBody?: Record<string, unknown>;
}

async function pickFreeModel(apiKey: string): Promise<PickedModel | null> {
  const deadline = Date.now() + PICK_BUDGET_MS;
  const res = await fetch("https://openrouter.ai/api/v1/models", {
    signal: AbortSignal.timeout(MODELS_FETCH_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { data: OpenRouterModel[] };
  const models = data.data ?? [];
  const ids = filterCandidates(models).slice(0, MAX_STATS_LOOKUPS);
  const stats = new Map(
    await Promise.all(ids.map(async (id) => [id, await fetchEndpointStats(id)] as const)),
  );
  const ranked = rankCandidates(ids, stats);
  console.log(
    `[provider-server] ranked: ${ranked
      .map((c) =>
        c.seconds === null
          ? `${c.id} (no stats)`
          : `${c.id} (${c.requests} req/30m, ~${Math.round(c.seconds)}s)`,
      )
      .join(", ") || "none"}`,
  );

  // Ping one at a time, most used first, and stop at the first that works:
  // every ping spends free-tier quota, so don't fire them all at once.
  for (const { id } of ranked) {
    if (deadline - Date.now() < 1_000) break;
    const ping = await pingModel(apiKey, id, deadline);
    if (ping === "fail") {
      console.log(`[provider-server] ${id} unavailable`);
      continue;
    }
    const meta = models.find((m) => m.id === id);
    return {
      model: id,
      // Strict JSON schema where the model supports it: without it some
      // models return mangled keys (e.g. '": pages"') or too few pages.
      structuredOutput: meta?.supported_parameters?.includes("structured_outputs")
        ? "json_schema"
        : "json_object",
      extraBody: ping === "ok" ? REASONING_OFF : undefined,
    };
  }
  return null;
}

export async function getDefaultProvider(): Promise<DefaultProviderResult> {
  const apiKey = process.env.OPENROUTER_API_KEY;
  if (!apiKey) return { error: "請點右上角設定 AI 供應商" };
  if (cached) return { provider: cached };

  const override = process.env.OPENROUTER_DEFAULT_MODEL;
  if (override) {
    // Pinned on purpose: keep the plain settings, which suit any model.
    cached = buildProvider(apiKey, { model: override, structuredOutput: "json_object" });
    return { provider: cached };
  }

  if (!inFlight) {
    inFlight = (async () => {
      try {
        const picked = await pickFreeModel(apiKey);
        if (!picked) return null;
        console.log(
          `[provider-server] selected default model: ${picked.model}` +
            ` (${picked.structuredOutput}, reasoning ${picked.extraBody ? "off" : "on"})`,
        );
        cached = buildProvider(apiKey, picked);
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

function buildProvider(apiKey: string, picked: PickedModel): ProviderSettings {
  return {
    id: "openrouter",
    name: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    apiKey,
    model: picked.model,
    isLocal: false,
    structuredOutput: picked.structuredOutput,
    ...(picked.extraBody ? { extraBody: picked.extraBody } : {}),
  };
}
