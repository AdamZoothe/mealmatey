// Meal Matey: server-side proxy to Claude.
// Holds the Anthropic key, checks the household's access, and caps weekly use.
import { createClient } from "npm:@supabase/supabase-js@2.45.4";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const ANON = Deno.env.get("SUPABASE_ANON_KEY")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const WEEKLY_CAP = Number(Deno.env.get("WEEKLY_CALL_CAP") ?? "200");
const MODELS: Record<string, string> = {
  quick: Deno.env.get("MODEL_QUICK") ?? "claude-haiku-5-5",
  default: Deno.env.get("MODEL_DEFAULT") ?? "claude-sonnet-5-5",
  complex: Deno.env.get("MODEL_COMPLEX") ?? "claude-sonnet-5-5",
};
const ALLOWED_ORIGINS = (Deno.env.get("ALLOWED_ORIGINS") ?? "https://mealmatey.com,https://www.mealmatey.com,https://mealmatey.app,https://mealmatey.netlify.app")
  .split(",").map((s) => s.trim());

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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors(req) });
  if (req.method !== "POST") return reply(req, 405, { code: "invalid_argument", message: "POST only" });
  if (!ANTHROPIC_KEY) return reply(req, 503, { code: "unavailable", message: "Claude isn't set up yet" });

  // Who is asking?
  const userClient = createClient(SUPABASE_URL, ANON, { global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } } });
  const { data: { user } } = await userClient.auth.getUser();
  if (!user) return reply(req, 401, { code: "not_granted", message: "Please sign in" });

  const admin = createClient(SUPABASE_URL, SERVICE);
  const { data: m } = await admin.from("members")
    .select("household_id, households(comp, plan, trial_ends)")
    .eq("user_id", user.id).limit(1).maybeSingle();
  if (!m) return reply(req, 403, { code: "not_granted", message: "No kitchen yet" });
  // deno-lint-ignore no-explicit-any
  const h = (m as any).households;
  const entitled = h?.comp || h?.plan === "active" || (h?.trial_ends && new Date(h.trial_ends) > new Date());
  if (!entitled) return reply(req, 402, { code: "payment_required", message: "Trial ended" });

  // Fair-use cap per household per rolling week.
  const since = new Date(Date.now() - 7 * 864e5).toISOString();
  const { count } = await admin.from("ai_usage").select("id", { count: "exact", head: true })
    .eq("household_id", m.household_id).gte("created_at", since);
  if ((count ?? 0) >= WEEKLY_CAP) return reply(req, 429, { code: "rate_limited", message: "Weekly limit reached" });

  let body: { messages?: unknown[]; tools?: unknown[]; tier?: string; kind?: string; max_tokens?: number };
  try { body = await req.json(); } catch { return reply(req, 400, { code: "invalid_argument", message: "Bad JSON" }); }
  if (!Array.isArray(body.messages) || !body.messages.length) return reply(req, 400, { code: "invalid_argument", message: "No messages" });

  const tier = body.tier && MODELS[body.tier] ? body.tier : "default";
  const model = MODELS[tier];
  const payload: Record<string, unknown> = {
    model,
    max_tokens: Math.min(body.max_tokens ?? (tier === "quick" ? 2000 : 8000), 12000),
    messages: body.messages,
  };
  if (Array.isArray(body.tools) && body.tools.length) payload.tools = body.tools;

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) {
    const code = r.status === 429 || r.status === 529 ? "rate_limited" : "unavailable";
    console.error("anthropic", r.status, JSON.stringify(out).slice(0, 500));
    return reply(req, r.status === 429 ? 429 : 502, { code, message: out?.error?.message ?? "Claude error" });
  }

  await admin.from("ai_usage").insert({
    household_id: m.household_id, user_id: user.id, kind: body.kind ?? "chat", model,
    input_tokens: out?.usage?.input_tokens ?? null, output_tokens: out?.usage?.output_tokens ?? null,
  });
  return reply(req, 200, { content: out.content, stop_reason: out.stop_reason, usage: out.usage });
});
