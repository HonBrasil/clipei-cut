// Jogadas na tela: recebe uma imagem por momento candidato (tela no momento + zoom no HUD antes/depois
// + linha do tempo) e a IA diz se houve uma jogada, de que tipo e quão forte.
import { admin, corsHeaders, env, fail, json, requireUser } from "../_shared/common.ts";

const MAX_FRAMES = 8;
const MAX_B64 = 480_000; // ~350 KB por imagem (1280×720 JPEG)
const DAILY = { paid: 2400, free: 200 }; // imagens por dia (triagem com o modelo barato)
const DAILY_SECOND = 60; // imagens por dia na "segunda opinião" (modelo mais forte, só planos pagos)

// O que o zoom do HUD mostra em cada categoria (o app recorta o mesmo canto)
const HUD: Record<string, string> = {
  fps: "o canto superior direito, onde fica o kill feed",
  br: "o canto superior direito (contador de abates, jogadores vivos e kill feed)",
  moba: "o lado direito (kill feed e placar de abates)",
  esportes: "o placar no canto superior esquerdo",
  luta: "o topo da tela (barras de vida, tempo e rounds)",
  terror: "o centro da tela",
  outros: "o centro da tela",
};

const CAT: Record<string, string> = {
  fps: "jogo de tiro em primeira pessoa (Valorant, CS2, CoD, Overwatch). Jogadas: abates em sequência no kill feed, headshot, ACE/clutch, vitória de round, morte engraçada, jogada com granada/habilidade decisiva.",
  br: "battle royale (Fortnite, Free Fire, Warzone, PUBG). Jogadas: derrubar/eliminar vários inimigos, contador de abates subindo, Victory Royale/Booyah/1º lugar, fuga no limite, círculo final, eliminação do jogador.",
  moba: "MOBA (LoL, Dota 2, Wild Rift, Mobile Legends). Jogadas: banners de Double/Triple/Quadra/Penta Kill ou Maniac/Savage, abate de objetivo grande (Barão, Dragão, Roshan, Lorde), teamfight vencida, destruição do Nexus/Ancient, Vitória/Derrota.",
  esportes: "jogo de esporte ou corrida (EA FC, NBA 2K, Rocket League, corrida). Jogadas: gol, cesta decisiva, replay, placar mudando, defesa difícil, final de partida, ultrapassagem ou batida, comemoração.",
  luta: "jogo de luta (Street Fighter, Tekken, Mortal Kombat). Jogadas: K.O., Perfect, Fatality, combo longo, golpe especial/super, virada com pouca vida, fim de round.",
  terror: "jogo de terror. Jogadas: aparição súbita do monstro (jumpscare), perseguição, morte do personagem, momento de tensão máxima, reação de susto.",
  outros: "jogo (qualquer gênero). Jogadas: vitória ou derrota, conquista/troféu na tela, chefão derrotado, acidente engraçado, explosão, momento inesperado, tela de fim de partida.",
};

// Formato da resposta garantido pelo provedor: quando a resposta termina normalmente, é sempre este JSON.
const SCHEMA = {
  type: "object",
  properties: {
    momentos: {
      type: "array",
      items: {
        type: "object",
        properties: {
          i: { type: "integer" },
          jogada: { type: "boolean" },
          forca: { type: "integer" },
          tipo: { type: "string" },
          descricao: { type: "string" },
        },
        required: ["i", "jogada", "forca", "tipo", "descricao"],
        additionalProperties: false,
      },
    },
  },
  required: ["momentos"],
  additionalProperties: false,
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return fail("metodo", "Use POST.", 405);
  const user = await requireUser(req);
  if (!user) return fail("nao_autenticado", "Faça login novamente.", 401);

  const body = await req.json().catch(() => ({}));
  const cat = String(body.category ?? "outros");
  if (!CAT[cat]) return fail("categoria", "Categoria inválida.");
  const frames = (Array.isArray(body.frames) ? body.frames : [])
    .filter((f: { t?: unknown; img?: unknown }) => Number.isFinite(Number(f?.t)) && typeof f?.img === "string" && (f.img as string).length < MAX_B64 && /^[A-Za-z0-9+/=]+$/.test(f.img as string))
    .slice(0, MAX_FRAMES) as Array<{ t: number; img: string }>;
  if (!frames.length) return fail("imagens", "Nenhuma imagem válida.");
  // nick só com caracteres comuns (vai dentro do texto para a IA)
  const hudText = body.customHud === true ? "a área que o próprio jogador marcou como o lugar onde o jogo mostra os abates" : HUD[cat];
  const nick = String(body.nick ?? "").replace(/[^\p{L}\p{N} _.\-#|]/gu, "").trim().slice(0, 32);

  // Limite diário de imagens por conta
  const db = admin();
  const { data: prof } = await db.from("profiles").select("plan").eq("id", user.id).single();
  const paid = prof?.plan && prof.plan !== "free";
  const since = new Date(Date.now() - 86400_000).toISOString();
  const { data: used } = await db.from("usage_events").select("audio_seconds").eq("user_id", user.id).eq("kind", "vision").gte("created_at", since);
  // Segunda opinião: só os momentos mais promissores vão para o modelo mais forte (planos pagos, com teto diário)
  const second = body.second === true;
  if (second) {
    if (!paid) return fail("plano", "A segunda opinião é dos planos pagos.", 403);
    const { data: used2 } = await db.from("usage_events").select("audio_seconds").eq("user_id", user.id).eq("kind", "vision2").gte("created_at", since);
    const n2 = (used2 ?? []).reduce((n, r) => n + Number(r.audio_seconds ?? 0), 0);
    if (n2 + frames.length > DAILY_SECOND) return fail("limite", "Limite diário da segunda opinião atingido.", 429);
  } else {
    const usedN = (used ?? []).reduce((n, r) => n + Number(r.audio_seconds ?? 0), 0);
    if (usedN + frames.length > (paid ? DAILY.paid : DAILY.free)) return fail("limite", "Limite diário da detecção de jogadas atingido. A análise segue só pela fala.", 429);
  }

  const content: unknown[] = [];
  // Exemplo real de jogada neste jogo, marcado pelo próprio jogador ("Ensinar uma jogada")
  const ref = typeof body.reference === "string" && body.reference.length < MAX_B64 && /^[A-Za-z0-9+/=]+$/.test(body.reference) ? body.reference : null;
  if (ref) {
    content.push({ type: "text", text: "EXEMPLO (não é para avaliar): o jogador marcou este momento como um abate/jogada real DESTE jogo. Use como referência de como um abate aparece na tela (onde surge o aviso, cores, ícones):" });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: ref } });
  }
  frames.forEach((f, i) => {
    content.push({ type: "text", text: `Imagem ${i} (momento ${Math.round(f.t)} s do vídeo):` });
    content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: f.img } });
  });
  content.push({
    type: "text",
    text:
      `Você analisa uma gravação de ${CAT[cat]}\n\n` +
      `COMO LER CADA IMAGEM (1280×720):\n` +
      `- Grande à esquerda: a tela no momento.\n` +
      `- Direita em cima: ZOOM em ${hudText} 2 s ANTES. Direita embaixo: o MESMO zoom 2 s DEPOIS. Compare os dois: o que apareceu de novo (linha nova no kill feed, mensagem de abate, número que subiu, placar que mudou) é a pista mais forte.\n` +
      `- Linha de baixo: a tela 2 s antes, a tela 2 s depois e, no canto direito, ZOOM no TOPO CENTRAL 2 s depois (onde aparecem avisos grandes: Double Kill, multikill, sequência de abates, torre/objetivo, vitória).\n` +
      `- Pistas de abate em MOBA: retrato de herói inimigo ficando cinza/com contador de renascimento no topo, mensagem de abate, ouro/recompensa subindo, aviso grande de sequência.\n\n` +
      (nick
        ? `O jogador gravando usa o nick "${nick}". Só conta como jogada dele quando o nick aparece do lado de quem eliminou (geralmente à esquerda na linha do kill feed) ou quando a tela mostra o feito dele (banner, contador dele). Abate de outros jogadores NÃO conta.\n`
        : `Abates do próprio jogador costumam aparecer DESTACADOS no kill feed (borda, fundo ou cor diferente das outras linhas). Prefira esses.\n`) +
      `\nNOTA ("forca"):\n` +
      `- 0: nada acontece (andar, menu, loading, tela parada, espectando).\n` +
      `- 40–59: jogada simples (1 abate, um gol comum, um susto pequeno).\n` +
      `- 60–79: boa (2 abates em sequência, headshot, objetivo grande, gol bonito, combo).\n` +
      `- 80–100: incrível (3+ abates, ace/clutch, multikill com banner, vitória/Victory Royale/Booyah, K.O. com virada, jumpscare forte).\n` +
      `Na dúvida entre ter e não ter, marque jogada com nota baixa (40–50) — melhor sobrar do que perder uma jogada.\n\n` +
      `Responda só JSON, um item por imagem numerada (o EXEMPLO não entra): {"momentos":[{"i":0,"jogada":true,"forca":0-100,"tipo":"palavra curta, ex.: triple kill","descricao":"até 8 palavras, em português"}]}`,
  });

  const model = second ? env("VISION_SECOND_MODEL", "claude-sonnet-5-5") : env("ANTHROPIC_MODEL", "claude-haiku-5-5");
  // O raciocínio do modelo conta neste limite. Com o valor antigo (1200) sobrava pouco para a resposta,
  // que podia vir cortada no meio, e o lote inteiro de imagens se perdia sem aviso.
  const maxTokens = 4000 + frames.length * 160;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": env("ANTHROPIC_API_KEY"), "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      output_config: { format: { type: "json_schema", schema: SCHEMA } },
      messages: [{ role: "user", content }],
    }),
  });
  if (!res.ok) {
    console.error("visão Anthropic", res.status, (await res.text()).slice(0, 300));
    return fail("provedor", "A IA de visão não respondeu.", 502);
  }
  const data = await res.json();
  // As imagens já foram cobradas pelo provedor: contam no limite diário mesmo se a resposta não servir
  await db.from("usage_events").insert({ user_id: user.id, kind: second ? "vision2" : "vision", audio_seconds: frames.length, provider: "anthropic" });

  const uso = {
    model,
    stop: String(data.stop_reason ?? ""),
    second,
    imgs: frames.length,
    max_tokens: maxTokens,
    in: data.usage?.input_tokens ?? null,
    out: data.usage?.output_tokens ?? null,
  };
  // Erro em vez de lista vazia: assim o app conta o lote como falha e, na segunda opinião, mantém a triagem.
  // Só "end_turn" é resposta completa; "max_tokens" (cortada) e "refusal" (recusada) não têm JSON utilizável.
  if (uso.stop !== "end_turn") {
    console.error("visão: resposta incompleta", JSON.stringify(uso));
    return fail("provedor", "A IA de visão não concluiu a resposta.", 502);
  }
  const text: string = (data.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
  let parsed: { momentos?: Array<Record<string, unknown>> } = {};
  try {
    parsed = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    console.error("visão: resposta não JSON", JSON.stringify(uso), text.slice(0, 200));
    return fail("provedor", "A IA de visão respondeu em formato inválido.", 502);
  }
  console.log("visão ok", JSON.stringify(uso));

  const events = (parsed.momentos ?? [])
    .filter((m) => Number.isInteger(m?.i) && frames[m.i as number] && (m?.jogada === true || second))
    .map((m) => ({
      t: frames[m.i as number].t,
      // na segunda opinião, "não é jogada" volta com nota 0 (o app usa para descartar o falso positivo)
      score: m?.jogada === true ? Math.max(0, Math.min(100, Math.round(Number(m.forca) || 0))) : 0,
      type: String(m.tipo ?? "jogada").slice(0, 30),
      label: String(m.descricao ?? "").slice(0, 80),
    }));
  return json({ events });
});
