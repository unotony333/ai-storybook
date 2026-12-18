// app/api/regenerate/route.ts
import { NextRequest, NextResponse } from "next/server";
import { regeneratePage } from "@/app/lib/openai";
import { friendlyAIError, remainingAITimeout } from "@/app/lib/ai-call";
import {
  MAX_OUTLINE_LENGTH,
  PAGE_COUNT,
  type PromptLang,
  type StoryPage,
} from "@/app/lib/types";
import { type ProviderSettings } from "@/app/lib/provider";
import {
  getDefaultProvider,
  reportDefaultProviderFailure,
} from "@/app/lib/provider-server";

interface Body {
  outline?: string;
  promptLang?: PromptLang;
  pageNumber?: number;
  otherPages?: StoryPage[];
  userHint?: string;
  provider?: ProviderSettings;
}

// Free models can be slow; give the function room instead of the platform default.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "請求格式錯誤" }, { status: 400 });
  }

  const outline = body.outline?.trim();
  const { promptLang, pageNumber, otherPages, userHint } = body;

  if (!outline) {
    return NextResponse.json({ error: "缺少 outline" }, { status: 400 });
  }
  if (outline.length > MAX_OUTLINE_LENGTH) {
    return NextResponse.json(
      { error: `大綱長度不可超過 ${MAX_OUTLINE_LENGTH} 字` },
      { status: 400 },
    );
  }
  if (promptLang !== "zh" && promptLang !== "en") {
    return NextResponse.json({ error: "promptLang 不正確" }, { status: 400 });
  }
  if (
    typeof pageNumber !== "number" ||
    pageNumber < 1 ||
    pageNumber > PAGE_COUNT
  ) {
    return NextResponse.json({ error: "pageNumber 不正確" }, { status: 400 });
  }
  if (
    !Array.isArray(otherPages) ||
    otherPages.length !== PAGE_COUNT - 1
  ) {
    return NextResponse.json(
      { error: `otherPages 必須有 ${PAGE_COUNT - 1} 筆` },
      { status: 400 },
    );
  }

  if (body.provider?.isLocal) {
    return NextResponse.json(
      { error: "本地模型請從前端直連" },
      { status: 400 },
    );
  }

  let provider: ProviderSettings;
  const usingDefault = !body.provider;
  if (body.provider) {
    provider = body.provider;
  } else {
    const def = await getDefaultProvider();
    if ("error" in def) {
      return NextResponse.json({ error: def.error }, { status: 503 });
    }
    provider = def.provider;
  }

  try {
    const page = await regeneratePage({
      provider,
      outline,
      lang: promptLang,
      pageNumber,
      otherPages,
      userHint: userHint?.trim() || undefined,
      timeoutMs: remainingAITimeout(startedAt),
    });
    return NextResponse.json({ page });
  } catch (e) {
    console.error("[/api/regenerate]", e);
    if (usingDefault) reportDefaultProviderFailure(provider.model, e);
    return NextResponse.json(
      { error: friendlyAIError(e) },
      { status: 500 },
    );
  }
}
