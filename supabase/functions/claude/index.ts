// Meal Matey: server-side AI proxy.
// - Kitchens with their own key (Anthropic, OpenAI or Google) use it, free and uncapped (bar a safety limit).
// - Everyone else uses Meal Matey's Claude key during the trial / subscription, with a weekly cap.
// - Keys are stored encrypted in Supabase Vault and never sent back to the browser.
// The app always receives replies in one shape (Anthropic-style content blocks), whichever provider answered.
// Auth is checked inside the function (auth.getUser), so the gateway JWT check is off to let CORS preflights through.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const env = (k: string, d = "") => Deno.env.get(k) ?? d;
const SUPABASE_URL = env("SUPABASE_URL");
const ANON = env("SUPABASE_ANON_KEY");
const SERVICE = env("SUPABASE_SERVICE_ROLE_KEY");
const HOUSE_KEY = env("ANTHROPIC_API_KEY");
const WEEKLY_CAP = Number(env("WEEKLY_CALL_CAP", "200"));
const OWN_KEY_CAP = Number(env("OWN_KEY_WEEKLY_CAP", "2000")); // safety net against runaway loops
const MODELS: Record<string, Record<string, string>> = {
  anthropic: { quick: env("ANTHROPIC_MODEL_QUICK", "claude-haiku-5-5"), default: env("ANTHROPIC_MODEL", "claude-sonnet-5-5") },
  openai: { quick: env("OPENAI_MODEL_QUICK", "gpt-6.2-sol"), default: env("OPENAI_MODEL", "gpt-6.2-sol") },
  google: { quick: env("GOOGLE_MODEL_QUICK", "gemini-flash-latest"), default: env("GOOGLE_MODEL", "gemini-flash-latest") },
};
const ALLOWED_ORIGINS = env("ALLOWED_ORIGINS", "https://mealmatey.com,https://www.mealmatey.com,https://mealmatey.app,https://mealmatey.netlify.app").split(",").map((s) => s.trim());

// deno-lint-ignore no-explicit-any
type Any = any;

function cors(req: Request) {
  const origin = req.headers.get("Origin") ?? "";
  const ok = ALLOWED_ORIGINS.includes(origin) || /^https:\/\/[a-z0-9-]+--mealmatey\.netlify\.app$/.test(origin) || origin.startsWith("http://localhost");
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
}
const reply = (req: Request, status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json" } });

/* ---------------- provider adapters ---------------- */
type Result = { content: Any[]; stop_reason: string; usage: { input_tokens?: number; output_tokens?: number } };
class ProviderError extends Error { constructor(public status: number, message: string) { super(message); } }

async function callAnthropic(key: string, model: string, maxTokens: number, messages: Any[], tools: Any[]): Promise<Result> {
  const body: Any = { model, max_tokens: maxTokens, messages };
  if (tools.length) body.tools = tools;
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new ProviderError(r.status, out?.error?.message ?? "Anthropic error");
  return { content: out.content, stop_reason: out.stop_reason, usage: out.usage ?? {} };
}

function safeJson(s: string) { try { return JSON.parse(s || "{}"); } catch { return {}; } }
const blockText = (c: Any) => typeof c === "string" ? c : JSON.stringify(c);

async function callOpenAI(key: string, model: string, maxTokens: number, messages: Any[], tools: Any[]): Promise<Result> {
  const msgs: Any[] = [];
  for (const m of messages) {
    if (typeof m.content === "string") { msgs.push({ role: m.role, content: m.content }); continue; }
    if (m.role === "assistant") {
      const text = m.content.filter((b: Any) => b.type === "text").map((b: Any) => b.text).join("");
      const calls = m.content.filter((b: Any) => b.type === "tool_use")
        .map((b: Any) => ({ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }));
      msgs.push({ role: "assistant", content: text || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      const parts: Any[] = [];
      for (const b of m.content) {
        if (b.type === "tool_result") msgs.push({ role: "tool", tool_call_id: b.tool_use_id, content: blockText(b.content) });
        else if (b.type === "text") parts.push({ type: "text", text: b.text });
        else if (b.type === "image" && b.source?.type === "base64") parts.push({ type: "image_url", image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` } });
      }
      if (parts.length) msgs.push({ role: "user", content: parts.length === 1 && parts[0].type === "text" ? parts[0].text : parts });
    }
  }
  const body: Any = { model, messages: msgs, max_completion_tokens: maxTokens };
  if (tools.length) body.tools = tools.map((t: Any) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.input_schema } }));
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST", headers: { Authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new ProviderError(r.status, out?.error?.message ?? "OpenAI error");
  const choice = out.choices?.[0] ?? {};
  const msg = choice.message ?? {};
  const content: Any[] = [];
  if (msg.content) content.push({ type: "text", text: msg.content });
  for (const tc of msg.tool_calls ?? []) content.push({ type: "tool_use", id: tc.id, name: tc.function?.name, input: safeJson(tc.function?.arguments) });
  const stop = (msg.tool_calls?.length) ? "tool_use" : choice.finish_reason === "length" ? "max_tokens" : "end_turn";
  return { content, stop_reason: stop, usage: { input_tokens: out.usage?.prompt_tokens, output_tokens: out.usage?.completion_tokens } };
}

function geminiSchema(s: Any): Any { // Gemini accepts a subset of JSON Schema
  if (!s || typeof s !== "object") return s;
  if (Array.isArray(s)) return s.map(geminiSchema);
  const o: Any = {};
  for (const [k, v] of Object.entries(s)) if (["type", "description", "properties", "items", "enum", "required", "nullable", "format"].includes(k)) o[k] = k === "properties" ? Object.fromEntries(Object.entries(v as Any).map(([pk, pv]) => [pk, geminiSchema(pv)])) : geminiSchema(v);
  return o;
}

async function callGoogle(key: string, model: string, maxTokens: number, messages: Any[], tools: Any[]): Promise<Result> {
  const idToName: Record<string, string> = {};
  const contents: Any[] = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "model" : "user";
    if (typeof m.content === "string") { contents.push({ role, parts: [{ text: m.content }] }); continue; }
    const parts: Any[] = [];
    for (const b of m.content) {
      if (b.type === "text") parts.push({ text: b.text });
      else if (b.type === "image" && b.source?.type === "base64") parts.push({ inlineData: { mimeType: b.source.media_type, data: b.source.data } });
      else if (b.type === "tool_use") { idToName[b.id] = b.name; parts.push({ functionCall: { name: b.name, args: b.input ?? {} } }); }
      else if (b.type === "tool_result") parts.push({ functionResponse: { name: idToName[b.tool_use_id] ?? "tool", response: { result: typeof b.content === "string" ? safeJson(b.content) : b.content } } });
    }
    contents.push({ role, parts });
  }
  const body: Any = { contents, generationConfig: { maxOutputTokens: maxTokens } };
  if (tools.length) body.tools = [{ functionDeclarations: tools.map((t: Any) => ({ name: t.name, description: t.description, parameters: geminiSchema(t.input_schema) })) }];
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: "POST", headers: { "x-goog-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new ProviderError(r.status, out?.error?.message ?? "Google error");
  const cand = out.candidates?.[0] ?? {};
  const content: Any[] = [];
  let calls = 0;
  for (const p of cand.content?.parts ?? []) {
    if (p.text) content.push({ type: "text", text: p.text });
    if (p.functionCall) { calls++; content.push({ type: "tool_use", id: "g" + crypto.randomUUID().slice(0, 12), name: p.functionCall.name, input: p.functionCall.args ?? {} }); }
  }
  const stop = calls ? "tool_use" : cand.finishReason === "MAX_TOKENS" ? "max_tokens" : "end_turn";
  return { content, stop_reason: stop, usage: { input_tokens: out.usageMetadata?.promptTokenCount, output_tokens: out.usageMetadata?.candidatesTokenCount } };
}

const CALLERS: Record<string, typeof callAnthropic> = { anthropic: callAnthropic, openai: callOpenAI, google: callGoogle };

async function checkKey(provider: string, key: string): Promise<boolean> {
  const r = provider === "anthropic"
    ? await fetch("https://api.anthropic.com/v1/models?limit=1", { headers: { "x-api-key": key, "anthropic-version": "2023-06-01" } })
    : provider === "openai"
    ? await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${key}` } })
    : await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { headers: { "x-goog-api-key": key } });
  await r.body?.cancel();
  return r.ok;
}

/* ---------------- request handling ---------------- */
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return reply(req, 405, { code: "invalid_argument", message: "POST only" });

  const userClient = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return reply(req, 401, { code: "not_granted", message: "Please sign in" });

  const admin = createClient(SUPABASE_URL, SERVICE);
  const { data: m } = await admin.from("members")
    .select("household_id, role, households(comp, plan, trial_ends)")
    .eq("user_id", user.id).limit(1).maybeSingle();
  if (!m) return reply(req, 403, { code: "not_granted", message: "No kitchen yet" });
  const hid = m.household_id as string;
  const h = (m as Any).households ?? {};

  let body: Any;
  try { body = await req.json(); } catch { return reply(req, 400, { code: "invalid_argument", message: "Bad JSON" }); }

  const { data: own } = await admin.from("household_ai").select("provider, hint").eq("household_id", hid).maybeSingle();
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const usedThisWeek = async () => {
    const { count } = await admin.from("ai_usage").select("id", { count: "exact", head: true }).eq("household_id", hid).gte("created_at", since);
    return count ?? 0;
  };
  const trialLive = !!h.trial_ends && new Date(h.trial_ends) > new Date();

  // ----- kitchen AI settings -----
  if (body.action === "ai_status") {
    return reply(req, 200, {
      own: own ?? null, comp: !!h.comp, plan: h.plan, trial_ends: h.trial_ends, trial_live: trialLive,
      used: await usedThisWeek(), cap: own ? OWN_KEY_CAP : WEEKLY_CAP, house_ready: !!HOUSE_KEY, role: m.role,
    });
  }
  if (body.action === "ai_set" || body.action === "ai_clear") {
    if (m.role !== "owner") return reply(req, 403, { code: "not_granted", message: "Only the kitchen’s owner can change its AI key" });
    if (body.action === "ai_clear") {
      const { error } = await admin.rpc("clear_household_ai", { p_household: hid });
      if (error) return reply(req, 500, { code: "unavailable", message: "Couldn’t remove the key" });
      return reply(req, 200, { ok: true });
    }
    const provider = String(body.provider ?? "");
    const key = String(body.key ?? "").trim();
    if (!CALLERS[provider]) return reply(req, 400, { code: "invalid_argument", message: "Pick Anthropic, OpenAI or Google" });
    if (key.length < 20 || key.length > 400 || /\s/.test(key)) return reply(req, 400, { code: "invalid_argument", message: "That doesn’t look like an API key" });
    let ok = false;
    try { ok = await checkKey(provider, key); } catch { ok = false; }
    if (!ok) return reply(req, 400, { code: "key_invalid", message: "That key didn’t work. Check it’s copied in full and has credit." });
    const { error } = await admin.rpc("set_household_ai", { p_household: hid, p_provider: provider, p_key: key });
    if (error) { console.error("set_household_ai", error.message); return reply(req, 500, { code: "unavailable", message: "Couldn’t save the key" }); }
    return reply(req, 200, { ok: true, provider, hint: key.slice(-4) });
  }

  // ----- an AI request -----
  if (!Array.isArray(body.messages) || !body.messages.length) return reply(req, 400, { code: "invalid_argument", message: "No messages" });
  let provider = "anthropic", key = HOUSE_KEY;
  if (own) {
    const { data: k } = await admin.rpc("get_household_ai", { p_household: hid });
    const row = Array.isArray(k) ? k[0] : k;
    if (!row?.api_key) return reply(req, 500, { code: "unavailable", message: "Couldn’t read your key" });
    provider = row.provider; key = row.api_key;
  } else {
    const entitled = h.comp || h.plan === "active" || trialLive;
    if (!entitled) return reply(req, 402, { code: "payment_required", message: "Trial ended" });
    if (!HOUSE_KEY) return reply(req, 503, { code: "unavailable", message: "Meal Matey’s AI isn’t set up yet" });
  }
  if (await usedThisWeek() >= (own ? OWN_KEY_CAP : WEEKLY_CAP)) return reply(req, 429, { code: "rate_limited", message: "Weekly limit reached" });

  const tier = body.tier === "quick" ? "quick" : "default";
  const model = MODELS[provider][tier];
  const maxTokens = Math.min(Number(body.max_tokens) || (tier === "quick" ? 2000 : 8000), 16000);
  const tools = Array.isArray(body.tools) ? body.tools : [];

  let out: Result;
  try {
    out = await CALLERS[provider](key, model, maxTokens, body.messages, tools);
  } catch (e) {
    const status = e instanceof ProviderError ? e.status : 502;
    console.error(provider, status, String((e as Error).message).slice(0, 300));
    if (own && (status === 401 || status === 403)) return reply(req, 400, { code: "key_invalid", message: "Your AI key was rejected. Check it on the People tab." });
    if (status === 429 || status === 529) return reply(req, 429, { code: "rate_limited", message: "The AI is busy. Try again in a minute." });
    return reply(req, 502, { code: "unavailable", message: "The AI didn’t answer. Try again." });
  }

  await admin.from("ai_usage").insert({
    household_id: hid, user_id: user.id, kind: String(body.kind ?? "chat").slice(0, 20), model: `${provider}:${model}`,
    input_tokens: out.usage?.input_tokens ?? null, output_tokens: out.usage?.output_tokens ?? null,
  });
  return reply(req, 200, out);
});
