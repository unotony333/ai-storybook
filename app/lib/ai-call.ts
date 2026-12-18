// app/lib/ai-call.ts
import OpenAI from "openai";
import { ProviderSettings } from "./provider";

export interface CallAIOptions {
  provider: ProviderSettings;
  systemPrompt: string;
  userMessage: string;
  schemaName: string;
  schema: Record<string, unknown>;
  schemaDescription: string;
  /** Server-side request timeout; defaults to SERVER_AI_TIMEOUT_MS. */
  timeoutMs?: number;
}

// API routes set maxDuration = 60. Keep AI calls inside this budget so the
// route can still answer with a JSON error before the platform kills it.
export const ROUTE_BUDGET_MS = 55_000;
const SERVER_AI_TIMEOUT_MS = 50_000;
const MIN_AI_TIMEOUT_MS = 5_000;

/** Time left for the AI call, given when the route started handling the request. */
export function remainingAITimeout(startedAt: number): number {
  return Math.max(MIN_AI_TIMEOUT_MS, ROUTE_BUDGET_MS - (Date.now() - startedAt));
}

export async function callAI<T>(opts: CallAIOptions): Promise<T> {
  const { provider, systemPrompt, userMessage, schemaName, schema, schemaDescription, timeoutMs } = opts;

  const isServer = typeof window === "undefined";
  // On the server, fail before the platform's maxDuration (60s) kills the
  // function, so the client gets a JSON error instead of a plain-text page.
  // The SDK's own `timeout` is not enough: it stops counting once response
  // headers arrive, and OpenRouter sends headers at once and then keeps the
  // body open with whitespace until the model finishes. An AbortSignal also
  // cancels reading the body.
  const deadline = isServer
    ? AbortSignal.timeout(timeoutMs ?? SERVER_AI_TIMEOUT_MS)
    : undefined;

  const client = new OpenAI({
    baseURL: provider.baseURL,
    apiKey: provider.apiKey || "no-key",
    defaultHeaders: provider.headers,
    dangerouslyAllowBrowser: true,
    ...(isServer ? { maxRetries: 0 } : {}),
  });

  const finalSystem = buildSystemPrompt(systemPrompt, provider.structuredOutput, schemaDescription);
  const responseFormat = buildResponseFormat(provider.structuredOutput, schemaName, schema);

  let completion: OpenAI.Chat.Completions.ChatCompletion;
  try {
    completion = await client.chat.completions.create(
      {
        model: provider.model,
        messages: [
          { role: "system", content: finalSystem },
          { role: "user", content: userMessage },
        ],
        ...(responseFormat ? { response_format: responseFormat } : {}),
        ...provider.extraBody,
      },
      deadline ? { signal: deadline } : undefined,
    );
  } catch (e) {
    if (deadline?.aborted) throw new OpenAI.APIConnectionTimeoutError();
    throw e;
  }

  const message = completion.choices[0]?.message as
    | { content?: string | null; reasoning_content?: string | null; reasoning?: string | null }
    | undefined;
  const raw =
    (message?.content && message.content.length > 0 ? message.content : null) ??
    message?.reasoning_content ??
    message?.reasoning ??
    null;
  if (!raw) throw new Error("AI 回傳空內容");
  const cleaned = extractJSON(raw);
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    throw new Error("AI 回傳格式錯誤，請換個模型或結構化模式");
  }
}

function buildSystemPrompt(
  base: string,
  mode: ProviderSettings["structuredOutput"],
  schemaDescription: string,
): string {
  if (mode === "json_schema") return base;
  if (mode === "json_object") {
    return `${base}

輸出格式（請嚴格遵守）：${schemaDescription}`;
  }
  // none
  return `${base}

輸出格式（請嚴格遵守）：${schemaDescription}

只回傳 JSON 本身，不要使用 markdown 程式碼區塊（例如 \`\`\`json），不要加任何額外說明。`;
}

function buildResponseFormat(
  mode: ProviderSettings["structuredOutput"],
  schemaName: string,
  schema: Record<string, unknown>,
):
  | { type: "json_schema"; json_schema: { name: string; strict: true; schema: Record<string, unknown> } }
  | { type: "json_object" }
  | undefined {
  if (mode === "json_schema") {
    return {
      type: "json_schema",
      json_schema: { name: schemaName, strict: true, schema },
    };
  }
  if (mode === "json_object") {
    return { type: "json_object" };
  }
  return undefined;
}

// instanceof alone misses the error when two copies of the SDK are loaded
// (ESM + CJS), and the SDK leaves .name as plain "Error".
export function isAITimeout(e: unknown): boolean {
  return (
    e instanceof OpenAI.APIConnectionTimeoutError ||
    (e as object | null)?.constructor?.name === "APIConnectionTimeoutError"
  );
}

export function friendlyAIError(e: unknown): string {
  const status = (e as { status?: number })?.status;
  const baseMsg = e instanceof Error ? e.message : "未知錯誤";
  if (status === 429) {
    return "額度或速率限制 (429)：請稍後再試，或在右上角改用其他 AI 供應商。";
  }
  if (status === 401) {
    return "API Key 無效或未授權 (401)：請在右上角設定檢查 key。";
  }
  if (status === 403) {
    return "權限不足 (403)：API Key 沒有存取此模型的權限。";
  }
  if (isAITimeout(e)) {
    return "AI 回應逾時：模型太慢或忙碌中，請稍後再試，或在右上角改用其他模型。";
  }
  if (status === 404) {
    return "找不到模型或端點 (404)：請確認 Base URL 與模型名稱正確。";
  }
  return baseMsg;
}

export function extractJSON(raw: string): string {
  let s = raw.trim();
  // Strip ```json ... ``` or ``` ... ``` fences if present
  const fenceMatch = s.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    s = fenceMatch[1].trim();
  }
  // If still has leading/trailing prose, find outermost {...}
  const first = s.indexOf("{");
  const last = s.lastIndexOf("}");
  if (first >= 0 && last > first) {
    return s.slice(first, last + 1);
  }
  return s;
}
