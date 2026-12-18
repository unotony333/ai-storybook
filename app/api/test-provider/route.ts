// app/api/test-provider/route.ts
import { NextRequest, NextResponse } from "next/server";
import OpenAI from "openai";
import { friendlyAIError } from "@/app/lib/ai-call";
import { type ProviderSettings } from "@/app/lib/provider";
import { getDefaultProvider } from "@/app/lib/provider-server";

interface Body {
  provider?: ProviderSettings;
}

// Free models can be slow; give the function room instead of the platform default.
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  let body: Body;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "請求格式錯誤" }, { status: 400 });
  }

  if (body.provider?.isLocal) {
    return NextResponse.json(
      { error: "本地模型請從前端直連測試" },
      { status: 400 },
    );
  }

  let provider: ProviderSettings;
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
    const client = new OpenAI({
      baseURL: provider.baseURL,
      apiKey: provider.apiKey || "no-key",
      defaultHeaders: provider.headers,
    });
    await client.models.list();
    return NextResponse.json({ ok: true });
  } catch (e) {
    console.error("[/api/test-provider]", e);
    return NextResponse.json(
      { error: friendlyAIError(e) },
      { status: 500 },
    );
  }
}
