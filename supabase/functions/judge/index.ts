// Juiz final: recebe TODOS os candidatos de um vídeo de uma vez (trecho falado + jogada + reação + 1 imagem)
// e devolve uma nota comparável entre eles, descarta os fracos e reescreve título e gancho com contexto.
// Modelo configurável pelo segredo JUDGE_MODEL (padrão: o mesmo modelo barato do resto do app).
import { admin, corsHeaders, env, fail, json, requireUser } from "../_shared/common.ts";

const MAX_CANDS = 120;
const MAX_IMGS = 40;
const MAX_B64 = 160_000; // imagem pequena (640×360)
const DAILY_CALLS = { paid: 60, free: 15 };

const CAT: Record<string, string> = {
  fps: "jogo de tiro (FPS)",
  br: "battle royale",
  moba: "MOBA",
  esportes: "jogo de esporte/corrida",
  luta: "jogo de luta",
  terror: "jogo de terror",
  outros: "jogo",
  conversa: "conversa / podcast / IRL",
};

type Cand = { i: number; dur: number; kind: string; text: string; game: string; reaction: string; score: number; img?: string };

const clean = (s: unknown, n: number) => String(s ?? "").replace(/[\r\n]+/g, " ").slice(0, n);

// Formato da resposta garantido pelo provedor: quando a resposta termina normalmente, é sempre este JSON.
const SCHEMA = {
  type: "object",
  properties: {
    clipes: {
      type: "array",
      items: {
        type: "object",
        properties: {
          i: { type: "integer" },
          keep: { type: "boolean" },
          nota: { type: "integer" },
          titulo: { type: "string" },
          gancho: { type: "string" },
        },
        required: ["i", "keep", "nota", "titulo", "gancho"],
        additionalProperties: false,
      },
    },
  },
  required: ["clipes"],
  additionalProperties: false,
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return fail("metodo", "Use POST.", 405);
  const user = await requireUser(req);
  if (!user) return fail("nao_autenticado", "Faça login novamente.", 401);

  const body = await req.json().catch(() => ({}));
  const cat = CAT[String(body.category)] ? String(body.category) : "outros";
  let imgs = 0;
  const cands: Cand[] = (Array.isArray(body.candidates) ? body.candidates : []).slice(0, MAX_CANDS).map((c: Record<string, unknown>, i: number) => {
    const img = typeof c.img === "string" && c.img.length < MAX_B64 && /^[A-Za-z0-9+/=]+$/.test(c.img) && imgs < MAX_IMGS ? (imgs++, c.img) : undefined;
    return {
      i,
      dur: Math.max(1, Math.round(Number(c.dur) || 0)),
      kind: ["fala", "jogada", "combo"].includes(String(c.kind)) ? String(c.kind) : "fala",
      text: clean(c.text, 900),
      game: clean(c.game, 80),
      reaction: clean(c.reaction, 20),
      score: Math.max(0, Math.min(100, Math.round(Number(c.score) || 0))),
      img,
    };
  });
  if (cands.length < 2) return json({ results: [] });

  const db = admin();
  const { data: prof } = await db.from("profiles").select("plan").eq("id", user.id).single();
  const paid = prof?.plan && prof.plan !== "free";
  const since = new Date(Date.now() - 86400_000).toISOString();
  const { count } = await db.from("usage_events").select("id", { count: "exact", head: true }).eq("user_id", user.id).eq("kind", "judge").gte("created_at", since);
  if ((count ?? 0) >= (paid ? DAILY_CALLS.paid : DAILY_CALLS.free)) return fail("limite", "Limite diário do juiz final atingido.", 429);

  const content: unknown[] = [
    {
      type: "text",
      text:
        `Você é editor-chefe de cortes virais para TikTok/Reels/Shorts. Vídeo do tipo: ${CAT[cat]}.\n` +
        `Abaixo estão TODOS os candidatos a clipe deste vídeo (vieram de análises separadas, então as notas antigas não são comparáveis). ` +
        `Compare todos entre si e dê uma nota final (0–100) que faça sentido no vídeo inteiro.\n\n` +
        `O que viraliza: gancho forte nos primeiros segundos, emoção real (risada, grito, susto, raiva), história com começo e fim, opinião forte, ` +
        `jogada impressionante COM reação do criador, momento engraçado ou inesperado. O que não viraliza: trecho morno, explicação longa sem emoção, ` +
        `fala que depende de contexto anterior, jogada simples sem reação.\n\n` +
        `Para cada candidato: "keep" (false só se for claramente fraco ou repetido), "nota", "titulo" (até 60 caracteres, chamativo, em português, ` +
        `sem clickbait mentiroso, cite o que acontece de verdade — herói, arma, jogada, assunto) e "gancho" (frase curta para a legenda de abertura, até 70 caracteres).\n\n`,
    },
  ];
  for (const c of cands) {
    content.push({
      type: "text",
      text:
        `#${c.i} · ${c.kind} · ${c.dur}s · nota antiga ${c.score}` +
        (c.game ? ` · jogada: ${c.game}` : "") +
        (c.reaction ? ` · reação: ${c.reaction}` : "") +
        `\nFala: "${c.text || "(sem fala)"}"`,
    });
    if (c.img) content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: c.img } });
  }
  content.push({
    type: "text",
    text: `\nResponda só JSON: {"clipes":[{"i":0,"keep":true,"nota":0-100,"titulo":"...","gancho":"..."}]} — um item para CADA candidato.`,
  });

  const model = env("JUDGE_MODEL", env("ANTHROPIC_MODEL", "claude-haiku-5-5"));
  // O modelo raciocina antes de responder e esse raciocínio conta no limite de tokens. O limite antigo
  // (200 + 90 por candidato) acabava no raciocínio e a resposta vinha sem texto nenhum.
  // Agora há folga para o raciocínio e ~160 tokens por candidato na resposta.
  const maxTokens = Math.min(24000, 3000 + cands.length * 160);
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      output_config: { effort: env("JUDGE_EFFORT", "low"), format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content }],
    }),
  });
  if (!res.ok) {
    console.error("juiz Anthropic", res.status, (await res.text()).slice(0, 300));
    return fail("provedor", "O juiz final não respondeu.", 502);
  }
  const data = await res.json();
  const uso = {
    model,
    stop: String(data.stop_reason ?? ""),
    cands: cands.length,
    imgs,
    max_tokens: maxTokens,
    in: data.usage?.input_tokens ?? null,
    out: data.usage?.output_tokens ?? null,
  };
  // Só "end_turn" é resposta completa; "max_tokens" (cortada) e "refusal" (recusada) não têm JSON utilizável.
  if (uso.stop !== "end_turn") {
    console.error("juiz: resposta incompleta", JSON.stringify(uso));
    return fail("provedor", "O juiz final não concluiu a resposta.", 502);
  }
  const text: string = (data.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
  let parsed: { clipes?: Array<Record<string, unknown>> } = {};
  try {
    parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    console.error("juiz: resposta não JSON", JSON.stringify(uso), text.slice(0, 200));
    return fail("provedor", "O juiz final respondeu em formato inválido.", 502);
  }
  console.log("juiz ok", JSON.stringify(uso));
  await db.from("usage_events").insert({
    user_id: user.id,
    kind: "judge",
    audio_seconds: cands.length,
    provider: "anthropic",
  });

  const results = (parsed.clipes ?? [])
    .filter((r) => Number.isInteger(r?.i) && cands[r.i as number])
    .map((r) => ({
      i: r.i as number,
      keep: r.keep !== false,
      score: Math.max(0, Math.min(99, Math.round(Number(r.nota) || 0))),
      title: clean(r.titulo, 70).trim(),
      hook: clean(r.gancho, 90).trim(),
    }));
  return json({ results, model });
});
