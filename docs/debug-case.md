# Debug 案例紀錄

本文件記錄開發 AI Storybook 過程中實際遇到的問題。每個案例都包含：我看到的錯誤、排查的過程、最終的解法。

---

## Case 1：OpenRouter 免費模型回傳被 markdown 包裹的 JSON

### 發生場景

實作 `provider-server.ts` 的免費模型自動挑選後，使用 OpenRouter 的免費模型（如 `deepseek/deepseek-chat-v3-0324:free`）生成故事，前端跳出「AI 回傳格式錯誤」。

### 看到的錯誤

```
SyntaxError: Unexpected token '`', "```json
{" is not valid JSON
```

### 排查過程

1. 在 `ai-call.ts` 的 `callAI` function 加了 `console.log("raw response:", raw)` 看原始回傳
2. 發現 AI 回傳的內容長這樣：

```
```json
{ "pages": [ ... ] }
```​
```

3. `JSON.parse` 直接吃到 ` ``` ` 開頭的字串，當然失敗
4. 這個問題只在 `structuredOutput: "json_object"` 和 `"none"` 模式出現，`"json_schema"` 模式不會（因為 OpenAI 的 strict schema 會強制輸出純 JSON）

### 解法

在 `ai-call.ts` 寫了 `extractJSON` function，先處理 markdown code fence，再定位最外層的 `{}`：

```ts
// app/lib/ai-call.ts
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
```

### 學到什麼

不能假設 AI 會乖乖回傳純 JSON，即使 prompt 裡寫了「只回傳 JSON」。免費模型尤其不穩定。所以 `callAI` 的流程是：拿到 raw → `extractJSON` 清理 → `JSON.parse` → 如果還是失敗才丟 error。

---

## Case 2：繁體中文輸入卻拿到簡體中文故事

### 發生場景

使用者用繁體中文輸入大綱「小熊去森林裡找朋友」，生成結果卻出現簡體字：「小熊去森林里找朋友」「开心地跑了过来」。

### 排查過程

1. 一開始 system prompt 只寫「使用繁體中文」，但 DeepSeek / Qwen 這類以簡體語料為主的模型會忽略
2. 嘗試在 prompt 加強語氣：「必須使用繁體中文，禁止簡體字」→ 改善了一些，但偶爾還是漏
3. 最後的想法：不靠 prompt 硬指定語言，改成自動偵測使用者輸入的書寫系統，然後在 prompt 裡直接告訴模型「跟使用者的書寫系統完全一致」

### 解法

在 `openai.ts` 寫了 `detectInputLang` function，用 regex 比對繁體字 vs 簡體字的特徵字元：

```ts
// app/lib/openai.ts
function detectInputLang(input: string): string {
  if (/[一-鿿]/.test(input)) {
    const simplifiedOnly = /[国学这个时来号长机为说会请这无么们对发产规东运动远车]/;
    const traditionalOnly = /[國學這個時來號長機為說會請這無麼們對發產規東運動遠車]/;
    if (traditionalOnly.test(input)) return "繁體中文（必須使用繁體字，禁止使用簡體字）";
    if (simplifiedOnly.test(input)) return "简体中文（必须使用简体字，禁止使用繁体字）";
    return "中文（與使用者輸入完全相同的書寫系統，不可在繁體與簡體之間切換）";
  }
  if (/[぀-ゟ゠-ヿ]/.test(input)) return "日本語";
  if (/[가-힯]/.test(input)) return "한국어";
  if (/^[\x20-\x7e\s\n\r\t]+$/.test(input.trim())) return "English";
  return "與使用者輸入完全相同的語言";
}
```

然後在 system prompt 裡動態插入偵測結果，並加上「違反視為失敗」的強調：

```
**語言要求（最重要，違反視為失敗）**：text 欄位的語言與書寫系統必須與使用者輸入完全相同；
如果使用者用繁體中文，禁止輸出簡體字（反之亦然）。
```

### 學到什麼

AI 不一定聽你的 prompt 指令，特別是語言這種事。與其用 prompt 硬壓，不如寫程式偵測 + 在 prompt 裡用偵測結果動態組合，效果好很多。「違反視為失敗」這種強烈措辭對某些模型有效。

---

## Case 3：本地模型 (Ollama) CORS 被擋

### 發生場景

在 `SettingsDialog` 選擇 Ollama preset 後按「測試連線」，直接報 `TypeError: Failed to fetch`。

### 排查過程

1. 打開 Chrome DevTools Network tab，看到 preflight request (OPTIONS) 被擋：`Access-Control-Allow-Origin` header 不存在
2. 確認是因為瀏覽器直接呼叫 `http://localhost:11434/v1`，跨了 origin（前端跑在 `localhost:3000`）
3. 想法：可以走 API Route 繞過去（server-to-server 沒有 CORS），但這樣就失去「本地模型不經 server」的意義

### 解法

兩層處理：

第一，在 `provider.ts` 裡把 Ollama 和 LM Studio 標記為 `isLocal: true`。前端判斷到 `isLocal` 時，直接從瀏覽器呼叫本地 API（用 OpenAI SDK 的 `dangerouslyAllowBrowser: true`），不走後端 API Route。

第二，使用者那邊需要設定 Ollama 允許 CORS。在 README 和 SettingsDialog 裡加上提示：

```
Ollama 需設定 OLLAMA_ORIGINS=* 來允許跨網域
LM Studio 需在 server 設定裡開啟 CORS
```

第三，在錯誤訊息裡做友善處理，偵測到 fetch/network/cors 相關錯誤時，顯示明確的中文提示而不是原始 error：

```ts
// app/story/page.tsx
if (isLocal && /fetch|network|cors/i.test(msg)) {
  return `無法連線到本地模型：${msg}。請確認服務已啟動且允許跨網域。`;
}
```

### 學到什麼

瀏覽器直連本地 API 這個架構決定，帶來了隱私好處（API key 不經 server），但 CORS 是不可避免的門檻。解法不是技術上繞過它，而是在 UX 上處理好：友善的錯誤訊息 + 清楚的設定指引。

---

## Case 4：AI 回傳頁數不穩定（3 頁或 7 頁）

### 發生場景

使用免費模型生成故事，有時候拿到 3 頁，有時候 7 頁，前端卡片渲染混亂。

### 排查過程

1. 在 `openai.ts` 的 `generateStory` 加 log，發現 `result.pages.length` 不是每次都等於 5
2. prompt 裡明明寫了「產出正好 5 頁」，但小模型（特別是免費模型和本地的小參數模型）常常無視
3. 用 `json_schema` strict 模式可以限制結構，但沒辦法限制 array length

### 解法

在 `generateStory` 裡加了嚴格驗證：如果回傳不是正好 5 頁，直接丟 error 讓使用者重試或換模型：

```ts
// app/lib/openai.ts
const pages = Array.isArray(result.pages) ? result.pages : [];
if (pages.length !== 5) {
  throw new Error(`AI 回傳 ${pages.length} 頁而非 5 頁，請改用其他模型或結構化模式`);
}
```

同時，每一頁的欄位也做了 defensive 處理，避免 AI 回傳缺欄位時前端 crash：

```ts
return pages.map((p, i) => ({
  pageNumber: i + 1,
  text: typeof p.text === "string" ? p.text : "",
  imagePrompt: typeof p.imagePrompt === "string" ? p.imagePrompt : "",
}));
```

### 學到什麼

AI 的輸出不等於 API——API 保證 schema，AI 不保證。即使用了 `json_schema` strict 模式，array 長度還是不在 schema 的控制範圍內。所以每一層都要做驗證：結構驗證（`extractJSON`）→ 數量驗證（頁數）→ 欄位驗證（型別檢查）。

---

## Case 5：部署後生成失敗，前端顯示 `Unexpected token 'A'`

### 發生場景

在 Vercel 上用預設設定（server 端的免費 OpenRouter 模型）生成故事，前端跳出：

```
Unexpected token 'A', "An error o"... is not valid JSON
```

### 排查過程

1. 錯誤是前端 `res.json()` 丟的：伺服器回的根本不是 JSON，而是一段以 `An error o…` 開頭的純文字
2. 這是 Vercel 在 function 逾時或當掉時回的錯誤頁（`An error occurred with your deployment`），我們的 route 根本沒有機會回 JSON
3. 為什麼會被中止？
   - route 沒設 `maxDuration`，時間上限走平台預設
   - OpenAI SDK 預設逾時 10 分鐘、還會重試 2 次，一定比平台的上限長
   - 免費模型生成 5 頁故事很慢，冷啟動時還要先挑模型

### 解法

前端改用 `readJSON` 先讀文字再解析，解析失敗時顯示 HTTP 狀態與原因，不再丟出看不懂的 SyntaxError：

```ts
// app/lib/read-json.ts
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
```

後端三個 API route 設 `export const maxDuration = 60`，並且把整個請求控制在 55 秒的預算內：選模型最多 15 秒，AI 呼叫只拿剩下的時間（`remainingAITimeout(startedAt)`），server 端不重試。這樣一定能在被平台中止前，自己回一個 JSON 錯誤。

### 學到什麼

前端不能假設 API 一定回 JSON：平台層（Vercel、proxy、CDN）出錯時回的是它自己的錯誤頁。所以要有防禦性的解析。後端則要自己掌握時間預算，在平台的硬上限之前收尾。

---

## Case 6：明明設了 50 秒逾時，還是 504

### 發生場景

Case 5 修完後，錯誤變成「伺服器處理逾時 (504)」。我們設的 AI 呼叫逾時理論上會在 50 秒回 JSON 錯誤，但實際上 function 還是跑到 60 秒被 Vercel 中止。

### 排查過程

1. 懷疑逾時根本沒生效，直接讀 `node_modules/openai/core.js` 的 `fetchWithTimeout`：

```js
const timeout = setTimeout(() => controller.abort(), ms);
return this.fetch.call(undefined, url, fetchOptions).finally(() => {
  clearTimeout(timeout);   // 收到回應標頭就停止計時
});
```

   SDK 一收到**回應標頭**就清掉計時器，之後讀 body 完全沒有時間限制

2. OpenRouter 對非串流請求的行為：先馬上回 200 和標頭，再一直送空白字元保持連線，直到模型生成完才送出 JSON。所以標頭幾乎立刻就到，逾時從來沒有機會觸發

3. 用本地模擬伺服器重現：先送標頭，每 0.5 秒送一個空白，8 秒後才回 JSON。逾時設 2 秒，請求還是跑滿 8 秒才「成功」

### 解法

除了 SDK 的 `timeout`，另外傳一個 `AbortSignal`。它的中斷會一路傳到讀 body 的那一段，時間到了就當成逾時回報：

```ts
// app/lib/ai-call.ts
const deadline = isServer ? AbortSignal.timeout(timeoutMs ?? SERVER_AI_TIMEOUT_MS) : undefined;
try {
  completion = await client.chat.completions.create({ ... }, deadline ? { signal: deadline } : undefined);
} catch (e) {
  if (deadline?.aborted) throw new OpenAI.APIConnectionTimeoutError();
  throw e;
}
```

同樣的模擬測試下，修正後剛好 2 秒就停。

另外，逾時錯誤的判斷不能只靠 `instanceof OpenAI.APIConnectionTimeoutError`：同時載入 SDK 的 ESM 和 CJS 兩份時會認不出來，而 SDK 的 `.name` 又只是 `"Error"`。所以寫了 `isAITimeout()`，連 constructor 名稱一起比對。

### 學到什麼

「設了 timeout」不等於「有逾時」，要確認它涵蓋的是哪一段。遇到「設定看起來對、行為卻不對」，最快的方法是直接讀依賴套件的原始碼，再用最小的模擬伺服器重現。

---

## Case 7：免費模型自動挑選選到一直逾時的模型

### 發生場景

逾時處理正確之後，畫面顯示「AI 回應逾時」，Vercel log 裡有：

```
[provider-server] dropping default model ~recursive/flint-latest:free after failure
```

這個模型根本不在偏好清單裡。

### 排查過程

1. 先把排查環境搬到本地：開放 openrouter.ai 的網路權限，用 `next dev` 打真實的 OpenRouter API，用預設設定呼叫 `/api/generate`，流程跟使用者在網頁上按生成一樣
2. 抓 `/v1/models` 對照，發現**偏好清單裡的模型 ID 已經全部下架**（清單是 2026-05 寫的，2026-12 一個都不剩）。程式只好照列表順序，選到排最前面的 `~recursive/flint-latest:free`
3. 用 app 真正的 `generateStory()` 對每個免費模型計時，跑同一份大綱：
   - `~recursive/flint-latest`：55 秒逾時，和線上的狀況一模一樣
   - `gemma-4-31b`：約 18 秒成功
   - 其他模型有的被限流（429）、有的回傳格式錯誤
4. 能用 JSON 模式的免費文字模型，**全部都是 reasoning 模型**。實測送 `reasoning: { enabled: false }` 關閉思考：
   - `nemotron` 從 20 秒、格式錯誤，變成 11 秒、5 頁正確
   - `flint` 回 400「Reasoning is mandatory」，思考關不掉
5. 一路測下來又陸續發現：
   - 1-token 的 ping 會通過，但真正生成時馬上 429，所以下一次挑模型又挑到同一個
   - `nemotron` 有時回傳結構正確、但 5 頁 text 全是空字串，原本會當成功回傳一本空白繪本
   - `nemotron` 用 `json_object` 時會吐出 `": pages"` 這種錯亂的 key；改用 `json_schema` 嚴格模式後，2 次都正確
   - 免費列表裡有音樂模型（`google/lyria-*`），價格也是 0，舊的篩選擋不掉
   - `~` 開頭的別名指向「最新版」，會接受關閉思考的參數卻照樣思考，ping 擋不掉
6. 寫死的清單一定會過時，所以去找 OpenRouter 有沒有可以自動排序的資料。每個模型的 `/api/v1/models/{id}/endpoints` 都有最近 30 分鐘的統計：可用率、延遲、速度（token/秒），以及請求數（`perf_last_30m_by_workload.text_generation.request_count`）。這些是 metadata 請求，不耗免費額度

### 解法

`app/lib/provider-server.ts` 改成完全不寫死模型清單：

1. **抓免費模型表**：只留價格 0、輸出只有文字、支援 `response_format` 的模型，排除 `~` 別名和 `openrouter/` 路由器
2. **依即時統計篩選**：可用率低於 80% 的來源跳過；用「延遲 + 1000 token ÷ 速度」估算生成時間，超過 40 秒排除
3. **依使用量排序**：剩下的照最近 30 分鐘請求數由多到少排，使用量一樣時快的優先。使用量第二的 `flint` 因為估計要 51 秒，在第 2 步就被排除了
4. **依序 ping，第一個成功就停**：不再一次平行 ping 全部，節省免費額度
5. **依模型調整設定**：
   - 支援 `structured_outputs` 的模型用 `json_schema`，其他的用 `json_object`
   - 先試關閉思考；模型回「Reasoning is mandatory」就開著思考使用
6. **失敗處理**：
   - 失敗的模型冷卻 5 分鐘不再挑
   - 不是逾時的失敗，如果時間還夠，同一個請求內換模型重試一次
   - 有空白頁的回應視為失敗，不再回傳空白繪本

實測結果：自動選到 `nemotron-3.5-super-vl`（14.7 萬次請求／30 分鐘），`/api/generate` 連續 3 次成功，每次 12 到 16 秒，`/api/regenerate` 約 6 秒。

### 學到什麼

- **免費模型的世界變化很快**，寫死的模型清單幾個月就會過時。要讓程式依當下的資料自己判斷，而不是依我寫程式那天的認知
- **只看一個指標會選錯**：只看速度會選到品質差的小模型，只看使用量會選到太慢的模型。要先用硬條件篩掉不能用的，再用使用量排序
- **在本地對真實 API 測，比在線上猜快很多**。這次每一個問題，都是在本地用真實資料跑一次就看出來的

---

## 總結

這些問題的共通點是：**AI 的輸出不可信，工程師的工作是在 AI 和使用者之間建立一層可靠的轉換**。

我的處理流程固定是：看 error → 加 log 確認原始資料 → 找出 root cause → 寫防呆邏輯 → 測試邊界情況。
