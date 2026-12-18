// app/lib/read-json.ts
// Parse an API response defensively. When the hosting platform (e.g. Vercel)
// kills a function on timeout or crash, it replies with a plain-text page like
// "An error occurred with your deployment ... FUNCTION_INVOCATION_TIMEOUT",
// and res.json() would throw an unhelpful SyntaxError.
export async function readJSON<T>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    const snippet = text.replace(/\s+/g, " ").trim().slice(0, 200);
    if (res.status === 504 || /TIMEOUT/i.test(text)) {
      throw new Error(
        `伺服器處理逾時 (${res.status})：AI 模型回應太慢，請稍後再試，或在右上角改用較快的模型。`,
      );
    }
    throw new Error(`伺服器錯誤 (${res.status})：${snippet || "無回應內容"}`);
  }
}
