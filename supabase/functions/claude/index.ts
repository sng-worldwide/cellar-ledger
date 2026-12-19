// Cellar Ledger: server function that calls Claude on behalf of signed-in, invited users.
// The Anthropic API key lives only here, as the ANTHROPIC_API_KEY secret.
//
// Optional secrets:
//   MODEL_DEFAULT  model for label reading and web lookups (default claude-sonnet-5-5)
//   MODEL_QUICK    model for the bottle chat and exchange rates (default claude-haiku-5-5)
import Anthropic from "npm:@anthropic-ai/sdk";

const MODEL_DEFAULT = Deno.env.get("MODEL_DEFAULT") || "claude-sonnet-5-5";
const MODEL_QUICK = Deno.env.get("MODEL_QUICK") || "claude-haiku-5-5";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;

const client = new Anthropic({ apiKey: Deno.env.get("ANTHROPIC_API_KEY") });

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const SYSTEM =
  "You are the research assistant inside a private wine cellar app. Follow the user's instructions exactly. " +
  "Your final answer must be only the JSON object the user asks for: no prose, no markdown fences. " +
  "Never invent ratings, prices or URLs; use null when unsure.";

// Calls a database function as the signed-in user, so row-level security and the invite list apply.
async function rpc(name: string, args: Record<string, unknown>, auth: string, apikey: string) {
  const r = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: auth, apikey },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`rpc ${name} failed: ${r.status}`);
  return await r.json();
}

function extractJson(text: string): unknown {
  const t = text.replace(/```(?:json)?/gi, "").trim();
  const a = t.indexOf("{"), b = t.lastIndexOf("}");
  if (a < 0 || b <= a) throw new Error("no json");
  return JSON.parse(t.slice(a, b + 1));
}

type Msg = { role: "user" | "assistant"; content: string | Anthropic.Messages.ContentBlockParam[] };
const IMG_TYPES = ["image/jpeg", "image/png", "image/webp"];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { code: "method" });

  const auth = req.headers.get("Authorization") || "";
  const apikey = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!auth.startsWith("Bearer ")) return reply(401, { code: "session_expired" });

  // Checks the invite list and the daily limit, and counts this call.
  let gate: { ok: boolean; reason?: string };
  try {
    gate = await rpc("claim_call", {}, auth, apikey);
  } catch {
    return reply(401, { code: "session_expired" });
  }
  if (!gate.ok) return reply(gate.reason === "not_invited" ? 403 : 429, { code: gate.reason === "not_invited" ? "not_granted" : "rate_limited" });

  let body: { prompt?: string; messages?: Msg[]; images?: { media_type: string; data: string }[]; webSearch?: boolean; tier?: string };
  try {
    body = await req.json();
  } catch {
    return reply(400, { code: "bad_request" });
  }

  // Build the conversation: either one prompt (with optional photos) or a short chat history.
  let messages: Msg[] = [];
  if (Array.isArray(body.messages)) {
    for (const m of body.messages.slice(-12)) {
      if ((m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") continue;
      const content = m.content.slice(0, 20000);
      const last = messages[messages.length - 1];
      if (last && last.role === m.role) last.content += "\n\n" + content;
      else messages.push({ role: m.role, content });
    }
    if (messages[0]?.role !== "user") return reply(400, { code: "bad_request" });
  } else if (typeof body.prompt === "string") {
    const content: Anthropic.Messages.ContentBlockParam[] = [];
    for (const im of (body.images || []).slice(0, 4)) {
      if (!IMG_TYPES.includes(im.media_type) || typeof im.data !== "string" || im.data.length > 7_000_000) {
        return reply(400, { code: "bad_image" });
      }
      content.push({ type: "image", source: { type: "base64", media_type: im.media_type as "image/jpeg", data: im.data } });
    }
    content.push({ type: "text", text: body.prompt.slice(0, 20000) });
    messages = [{ role: "user", content }];
  } else return reply(400, { code: "bad_request" });

  const quick = body.tier === "quick";
  const model = quick ? MODEL_QUICK : MODEL_DEFAULT;
  const tools: Anthropic.Messages.ToolUnion[] = body.webSearch
    ? [{ type: "web_search_20260318", name: "web_search", max_uses: 5 }]
    : [];

  let inTok = 0, outTok = 0, searches = 0;
  const out = await (async (): Promise<Response> => {
  try {
    let res: Anthropic.Beta.Messages.BetaMessage | undefined;
    const convo: Anthropic.Beta.Messages.BetaMessageParam[] = messages as Anthropic.Beta.Messages.BetaMessageParam[];
    for (let i = 0; i < 4; i++) {
      res = await client.beta.messages.create({
        model,
        max_tokens: 16000,
        system: SYSTEM,
        messages: convo,
        ...(tools.length ? { tools: tools as Anthropic.Beta.Messages.BetaToolUnion[] } : {}),
        output_config: { effort: quick ? "low" : "medium" },
        // Sonnet/Opus: if a safety check declines, the API retries on a suitable model.
        ...(/opus|sonnet|fable/.test(model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
      } as Anthropic.Beta.Messages.MessageCreateParamsNonStreaming);
      inTok += res.usage.input_tokens + (res.usage.cache_read_input_tokens || 0) + (res.usage.cache_creation_input_tokens || 0);
      outTok += res.usage.output_tokens;
      searches += res.usage.server_tool_use?.web_search_requests || 0;
      if (res.stop_reason !== "pause_turn") break;
      convo.push({ role: "assistant", content: res.content as Anthropic.Beta.Messages.BetaContentBlockParam[] });
    }
    if (!res || res.stop_reason === "refusal") return reply(422, { code: "refused" });

    // Use the text written after the last tool call: that is the final answer.
    let lastTool = -1;
    res.content.forEach((b, i) => { if (b.type !== "text" && b.type !== "thinking") lastTool = i; });
    const text = res.content.slice(lastTool + 1).filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("");
    let result: unknown;
    try {
      result = extractJson(text || res.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join(""));
    } catch {
      return reply(502, { code: "invalid_json" });
    }
    return reply(200, { result });
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return reply(429, { code: "rate_limited" });
    if (e instanceof Anthropic.AuthenticationError) return reply(500, { code: "bad_api_key" });
    if (e instanceof Anthropic.APIError) {
      console.error("Anthropic error", e.status, e.message);
      return reply(502, { code: e.status === 400 && /credit/i.test(e.message) ? "no_credit" : "api_error" });
    }
    console.error(e);
    return reply(500, { code: "failed" });
  }
  })();
  if (inTok || outTok) {
    await rpc("record_usage", { p_input: inTok, p_output: outTok, p_searches: searches }, auth, apikey).catch(() => {});
  }
  return out;
});
