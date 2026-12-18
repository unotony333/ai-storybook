// app/api/generate/route.ts
import { NextRequest, NextResponse } from "next/server";
import { generateStory } from "@/app/lib/openai";
import { friendlyAIError, remainingAITimeout } from "@/app/lib/ai-call";
import { MAX_OUTLINE_LENGTH, type PromptLang } from "@/app/lib/types";
import { type ProviderSettings } from "@/app/lib/provider";
import {
  getDefaultProvider,
  reportDefaultProviderFailure,
} from "@/app/lib/provider-server";

interface Body {
  outline?: string;
  promptLang?: PromptLang;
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
  const promptLang = body.promptLang;

  if (!outline) {
    return NextResponse.json({ error: "請輸入大綱" }, { status: 400 });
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
    const pages = await generateStory(
      provider,
      outline,
      promptLang,
      remainingAITimeout(startedAt),
    );
    return NextResponse.json({ pages });
  } catch (e) {
    console.error("[/api/generate]", e);
    if (usingDefault) reportDefaultProviderFailure(provider.model, e);
    return NextResponse.json(
      { error: friendlyAIError(e) },
      { status: 500 },
    );
  }
}
