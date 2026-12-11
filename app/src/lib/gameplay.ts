// Detecção de jogadas: o PC acha os momentos candidatos (picos de áudio e mudanças bruscas de
// imagem, sem custo) e só esses momentos vão para a IA de visão, que diz se houve jogada.
import { readFile } from "@tauri-apps/plugin-fs";
import { join } from "@tauri-apps/api/path";
import { run, streamFfmpeg, workDir } from "./ffmpeg";
import { authHeaders, fnUrl, parse } from "./ai";
import type { GameCategory, GameEvent, GameStats, Transcript, VideoInfo } from "./types";
import { announcerEvents, mergeEvents } from "./announcer";
import { findSimilar, soundPrint, type PlayExample } from "./sound";

export const GAME_CATS: Array<{ id: GameCategory; label: string; icon: string; hint: string }> = [
  { id: "fps", label: "FPS", icon: "🎯", hint: "Valorant, CS2, CoD, Overwatch" },
  { id: "br", label: "Battle Royale", icon: "🪂", hint: "Fortnite, Free Fire, Warzone, PUBG" },
  { id: "moba", label: "MOBA", icon: "🛡️", hint: "LoL, Dota 2, Wild Rift, Mobile Legends" },
  { id: "esportes", label: "Esportes", icon: "⚽", hint: "EA FC, NBA 2K, Rocket League, corrida" },
  { id: "luta", label: "Luta", icon: "🥊", hint: "Street Fighter, Tekken, Mortal Kombat" },
  { id: "terror", label: "Terror", icon: "👻", hint: "Jogos de susto e suspense" },
  { id: "outros", label: "Outros jogos", icon: "🎮", hint: "Minecraft, GTA, aventura, qualquer jogo" },
  { id: "conversa", label: "Conversa / IRL", icon: "🎙️", hint: "Podcast, react, bate-papo (só a fala)" },
];

export const isGame = (c: GameCategory | undefined) => !!c && c !== "conversa";

/** Categorias em que faz sentido informar o nick (para a IA achar os SEUS abates no kill feed). */
export const usesNick = (c: GameCategory | undefined) => c === "fps" || c === "br" || c === "moba";

/**
 * Canto do HUD que ganha zoom em cada categoria (frações do quadro). O recorte tem a mesma
 * proporção do vídeo: s = fração da largura e da altura.
 */
export type HudBox = { x: number; y: number; s: number };

/** Recorte do FFmpeg para a área do HUD (sempre dentro do quadro, sem notação científica). */
function cropExpr(h: HudBox): string {
  const s = Math.min(1, Math.max(0.1, h.s));
  const x = Math.min(1 - s, Math.max(0, h.x));
  const y = Math.min(1 - s, Math.max(0, h.y));
  const f = (n: number) => n.toFixed(4);
  return `iw*${f(s)}:ih*${f(s)}:iw*${f(x)}:ih*${f(y)}`;
}
export const HUD: Record<GameCategory, HudBox & { weight: number }> = {
  fps: { x: 0.7, y: 0, s: 0.3, weight: 1.3 }, // kill feed
  br: { x: 0.7, y: 0, s: 0.3, weight: 1.1 }, // contador de abates / vivos / kill feed
  moba: { x: 0.7, y: 0.1, s: 0.3, weight: 1.1 }, // kill feed e placar
  esportes: { x: 0, y: 0, s: 0.3, weight: 1.2 }, // placar
  luta: { x: 0.3, y: 0, s: 0.4, weight: 0.8 }, // barras de vida
  terror: { x: 0.3, y: 0.3, s: 0.4, weight: 0.3 }, // centro
  outros: { x: 0.3, y: 0.3, s: 0.4, weight: 0.5 }, // centro
  conversa: { x: 0.3, y: 0.3, s: 0.4, weight: 0 },
};

// ---------- 1. Energia do áudio (1 valor por segundo, em dB) ----------
export async function audioEnergy(video: VideoInfo, onProgress: (p: number) => void = () => {}): Promise<number[]> {
  if (!video.hasAudio) return [];
  const lines = await streamFfmpeg(
    ["-i", video.path, "-vn", "-ac", "1", "-af", "aresample=8000,asetnsamples=n=8000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-", "-f", "null", "-"],
    video.duration,
    onProgress,
    Math.max(120_000, video.duration * 100),
  );
  const out: number[] = [];
  let t = 0;
  for (const line of lines) {
    const pt = /pts_time:([\d.]+)/.exec(line);
    if (pt) t = Math.round(Number(pt[1]));
    const db = /RMS_level=(-?[\d.]+|-inf)/.exec(line);
    if (db) out[t] = db[1] === "-inf" ? -90 : Math.max(-90, Number(db[1]));
  }
  for (let i = 0; i < out.length; i++) if (out[i] === undefined) out[i] = -90;
  return out;
}

// ---------- 2. Mudanças de imagem (só quadros-chave: rápido) ----------
// Mede duas coisas na mesma leitura: corte de cena na tela toda e mudança no canto do HUD
// (ex.: entrada nova no kill feed, placar mudando).
export type SceneInfo = { cuts: Array<{ t: number; s: number }>; hud: Array<{ t: number; s: number }> };

export async function sceneChanges(video: VideoInfo, h: HudBox, onProgress: (p: number) => void = () => {}): Promise<SceneInfo> {
  const graph =
    `[0:v]split=2[f][h];` +
    `[f]scale=160:-2,select='gte(scene,0)',metadata=mode=print:key=lavfi.scene_score:value=0.1:function=greater:file=-[o];` +
    `[h]crop=${cropExpr(h)},scale=192:-2,select='gte(scene,0)',metadata=mode=add:key=hud:value=1,metadata=mode=print:file=-,nullsink`;
  const lines = await streamFfmpeg(
    ["-skip_frame", "nokey", "-i", video.path, "-an", "-sn", "-filter_complex", graph, "-map", "[o]", "-f", "null", "-"],
    video.duration,
    onProgress,
    // no máximo ~10% da duração do vídeo (mín. 1,5 min); depois segue com o que já achou
    Math.max(90_000, video.duration * 100),
  );
  const out: SceneInfo = { cuts: [], hud: [] };
  let t = -1;
  let sc = -1;
  let isHud = false;
  const flush = () => {
    if (t >= 0 && sc >= 0) (isHud ? out.hud : out.cuts).push({ t, s: sc });
    sc = -1;
    isHud = false;
  };
  for (const line of lines) {
    const pt = /pts_time:([\d.]+)/.exec(line);
    if (pt) {
      flush();
      t = Number(pt[1]);
      continue;
    }
    const m = /scene_score=([\d.]+)/.exec(line);
    if (m) sc = Number(m[1]);
    if (/^hud=1/.test(line.trim())) isHud = true;
  }
  flush();
  return out;
}

// ---------- 3. Momentos candidatos ----------
const WEIGHTS: Record<GameCategory, { audio: number; scene: number }> = {
  fps: { audio: 1, scene: 0.8 },
  br: { audio: 1, scene: 0.8 },
  moba: { audio: 0.8, scene: 1 },
  esportes: { audio: 1.2, scene: 0.6 },
  luta: { audio: 0.8, scene: 1 },
  terror: { audio: 1.4, scene: 0.7 },
  outros: { audio: 1, scene: 0.8 },
  conversa: { audio: 1, scene: 0 },
};

export function pickCandidates(energy: number[], scenes: SceneInfo, duration: number, cat: GameCategory, priority: number[] = []): number[] {
  const w = WEIGHTS[cat];
  const score = new Map<number, number>();
  const add = (t: number, v: number) => {
    const k = Math.max(0, Math.min(Math.floor(duration), Math.round(t)));
    score.set(k, (score.get(k) ?? 0) + v);
  };
  // Picos de áudio: bem acima do volume normal daquele trecho (mediana de ±30 s)
  for (let i = 0; i < energy.length; i++) {
    const win = energy.slice(Math.max(0, i - 30), i + 31).filter((x) => x > -80).sort((a, b) => a - b);
    if (!win.length) continue;
    const med = win[Math.floor(win.length / 2)];
    const jump = energy[i] - med;
    if (jump > 7 && energy[i] > -38) add(i, jump * w.audio);
  }
  for (const s of scenes.cuts) add(s.t, s.s * 25 * w.scene);
  // mesmo som do exemplo ensinado pelo jogador: prioridade máxima
  for (const t of priority) add(t, 60);
  // Mudança no canto do HUD bem acima do normal daquele trecho (kill feed, placar, contador)
  const hw = HUD[cat].weight;
  const hs = scenes.hud;
  const spikes: Array<{ t: number; v: number }> = [];
  for (let i = 0; i < hs.length; i++) {
    const win = hs.slice(Math.max(0, i - 15), i + 16).map((x) => x.s).sort((a, b) => a - b);
    const med = win[Math.floor(win.length / 2)] ?? 0;
    const v = hs[i].s;
    if (v > Math.max(0.006, med * 4)) spikes.push({ t: hs[i].t, v: Math.min(20, (v / Math.max(med, 0.002)) * 2) * hw });
  }
  // Linha nova no kill feed muda o canto 2 vezes: quando aparece e quando some (~3–8 s depois).
  // O que importa é quando aparece, então o primeiro de um par ganha bônus.
  for (const sp of spikes) {
    const pairEnd = spikes.some((o) => o.t - sp.t >= 3 && o.t - sp.t <= 8);
    const pairStart = spikes.some((o) => sp.t - o.t >= 3 && sp.t - o.t <= 8);
    add(sp.t, pairEnd ? sp.v * 1.5 : pairStart ? sp.v * 0.5 : sp.v);
  }

  // Junta o que está a menos de 6 s e escolhe os melhores, espaçados
  const perHour = 80;
  const max = Math.min(220, Math.max(12, Math.ceil((duration / 3600) * perHour)));
  const ranked = [...score.entries()]
    .map(([t, v]) => ({ t, v: v + [...score.entries()].filter(([u]) => u !== t && Math.abs(u - t) <= 6).reduce((n, [, x]) => n + x * 0.5, 0) }))
    .sort((a, b) => b.v - a.v);
  const chosen: number[] = [];
  for (const c of ranked) {
    if (chosen.length >= max) break;
    if (chosen.some((t) => Math.abs(t - c.t) < 9)) continue;
    chosen.push(c.t);
  }
  // Sobrou vaga? Completa com pontos espalhados pelo vídeo (pega jogada silenciosa sem sinal nenhum)
  if (chosen.length < max) {
    const free = max - chosen.length;
    const step = duration / (free + 1);
    for (let k = 1; k <= free; k++) {
      const t = Math.round(k * step);
      if (!chosen.some((u) => Math.abs(u - t) < 15)) chosen.push(t);
    }
  }
  return chosen.sort((a, b) => a - b);
}

// ---------- 4. Imagem para a IA (1280×720) ----------
// ┌──────────────────────────┬─────────────┐
// │                          │ HUD 2 s ANTES│
// │   tela no momento (t)    ├─────────────┤
// │                          │HUD 2 s DEPOIS│
// ├────────┬────────┬────────┴─────────────┤
// │ t − 2s │ t + 2s │ topo central +2s (zoom) │
// └────────┴────────┴────────┘   ← avisos grandes (multikill, objetivo, vitória)
// O zoom no HUD deixa o kill feed/placar legível, e antes × depois mostra o que apareceu de novo.
export async function sheet(video: VideoInfo, t: number, h: HudBox, dir: string, i: number): Promise<string | null> {
  const file = `cand_${i}.jpg`;
  const end = Math.max(0, video.duration - 0.5);
  const at = [t - 2, t, t + 2].map((x) => Math.min(end, Math.max(0, x)));
  const fit = (w: number, hh: number) => `scale=${w}:${hh}:force_original_aspect_ratio=decrease,pad=${w}:${hh}:(ow-iw)/2:(oh-ih)/2,setsar=1`;
  const roi = `crop=${cropExpr(h)},${fit(426, 240)}`;
  const graph =
    `[0:v]split=2[p0a][p0b];[p0a]${roi}[ra];[p0b]${fit(426, 240)}[s0];` +
    `[1:v]${fit(854, 480)}[main];` +
    `[2:v]split=3[p2a][p2b][p2c];[p2a]${roi}[rb];[p2b]${fit(426, 240)}[s2];` +
    `[p2c]crop=iw*0.4:ih*0.4:iw*0.3:0,${fit(426, 240)}[s3];` +
    `[main][ra][rb][s0][s2][s3]xstack=inputs=6:layout=0_0|854_0|854_240|0_480|426_480|852_480:fill=black[v]`;
  const args = ["-y", "-hide_banner", "-loglevel", "error"];
  for (const x of at) args.push("-ss", x.toFixed(2), "-i", video.path);
  args.push("-filter_complex", graph, "-map", "[v]", "-frames:v", "1", "-q:v", "7", file);
  const r = await run("ffmpeg", args, dir);
  if (r.code !== 0) return null;
  return join(dir, file);
}

export async function toBase64(path: string): Promise<string> {
  // leitura direta do arquivo (fetch no endereço asset:// é bloqueado no Windows por ser outra origem)
  const buf = await readFile(path);
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return btoa(s);
}

// ---------- Tudo junto ----------
export type DetectResult = { events: GameEvent[]; stats: GameStats; energy?: number[] };

export async function detectPlays(
  video: VideoInfo,
  cat: GameCategory,
  onProgress?: (p: number) => void,
  opts: { nick?: string; hud?: HudBox | null; examples?: PlayExample[]; transcript?: Transcript; paid?: boolean } = {},
): Promise<DetectResult> {
  const stats: GameStats = { cands: 0, analyzed: 0, failed: 0, custom: !!opts.hud };
  if (!isGame(cat)) return { events: [], stats };
  // 1) Narrador do jogo na transcrição (grátis)
  const spoken = announcerEvents(opts.transcript, cat);
  stats.announcer = spoken.length;
  const examples = (opts.examples ?? []).slice(-3);
  const soundEx = examples.filter((e) => e.cells?.length);
  const reference = [...examples].reverse().find((e) => e.img)?.img ?? null;
  const hud = opts.hud ?? HUD[cat];
  // Etapa local (no PC): 0–40% da barra
  let pa = 0;
  let pv = 0;
  const local = () => onProgress?.(0.01 + 0.39 * (video.hasAudio ? (pa + pv) / 2 : pv));
  local();
  const [energy, scenes, print] = await Promise.all([
    audioEnergy(video, (p) => ((pa = p), local())).catch(() => []),
    sceneChanges(video, hud, (p) => ((pv = p), local())).catch((): SceneInfo => ({ cuts: [], hud: [] })),
    soundEx.length ? soundPrint(video).catch(() => null) : Promise.resolve(null),
  ]);
  onProgress?.(0.4);
  // 2) Mesmo som do exemplo ensinado (grátis)
  const heard: GameEvent[] = [];
  if (print) {
    for (const ex of soundEx) {
      for (const m of findSimilar(print, ex.cells!)) {
        heard.push({ t: m.t, score: Math.round(50 + 35 * Math.min(1, Math.max(0, (m.sim - 0.55) / 0.45))), type: "som", label: "mesmo som do exemplo" });
      }
    }
  }
  stats.sound = heard.length;
  const free = mergeEvents(spoken, heard);
  const cands = pickCandidates(energy, scenes, video.duration, cat, heard.map((e) => e.t));
  stats.cands = cands.length;
  if (!cands.length) return { events: free, stats, energy };

  const dir = await workDir("gameplay");
  let events: GameEvent[] = [];
  const imgs = new Map<number, string>(); // momento → imagem já enviada (reaproveitada na segunda opinião)
  const BATCH = 6;
  const visionCall = async (frames: Array<{ t: number; img: string }>, second: boolean) => {
    const res = await fetch(fnUrl("vision"), {
      method: "POST",
      headers: { ...(await authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({ category: cat, frames, nick: (opts.nick ?? "").trim().slice(0, 32), customHud: !!opts.hud, reference, second }),
    });
    return ((await parse(res)) as { events: GameEvent[] }).events ?? [];
  };
  for (let b = 0; b < cands.length; b += BATCH) {
    const group = cands.slice(b, b + BATCH);
    const frames: Array<{ t: number; img: string }> = [];
    for (let k = 0; k < group.length; k++) {
      try {
        const p = await sheet(video, group[k], hud, dir, b + k);
        if (p) {
          const img = await toBase64(p);
          frames.push({ t: group[k], img });
          imgs.set(group[k], img);
        }
        else stats.failed++;
      } catch (e) {
        stats.failed++;
        stats.error ??= `Imagem: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    if (frames.length) {
      try {
        events.push(...(await visionCall(frames, false)));
        stats.analyzed += frames.length;
      } catch (e) {
        stats.failed += frames.length;
        stats.error ??= e instanceof Error ? e.message : String(e);
        console.warn("visão", e);
        // limite diário: não adianta continuar
        if (String(e).includes("limite")) break;
      }
    }
    onProgress?.(0.4 + (opts.paid ? 0.45 : 0.6) * Math.min(1, (b + BATCH) / cands.length));
  }

  // 2b) Segunda opinião (planos pagos): o modelo mais forte revê só os momentos que importam —
  // notas médias (dúvida) e momentos em que o som/narrador indicam jogada mas a triagem disse "não".
  if (opts.paid && imgs.size) {
    const haiku = new Map(events.map((e) => [e.t, e.score]));
    const near = (t: number, list: GameEvent[]) => list.some((e) => Math.abs(e.t - t) <= 4);
    const n = Math.min(60, Math.max(5, Math.ceil((video.duration / 3600) * 15)));
    const pick = [...imgs.keys()]
      .map((t) => {
        const h = haiku.get(t) ?? 0;
        const local = near(t, heard) || near(t, spoken);
        const v = (h >= 40 ? 100 - Math.abs(h - 65) : 0) + (local && h < 40 ? 80 : 0) + h * 0.2;
        return { t, v };
      })
      .filter((x) => x.v > 0)
      .sort((a, b) => b.v - a.v)
      .slice(0, n)
      .map((x) => x.t);
    let reviewed = 0;
    for (let b = 0; b < pick.length; b += BATCH) {
      const frames = pick.slice(b, b + BATCH).map((t) => ({ t, img: imgs.get(t)! }));
      try {
        const second = await visionCall(frames, true);
        const ts = new Set(frames.map((f) => f.t));
        // a opinião do modelo mais forte substitui a da triagem nesses momentos
        events = events.filter((e) => !ts.has(e.t)).concat(second.filter((e) => e.score > 0));
        reviewed += frames.length;
      } catch (e) {
        console.warn("segunda opinião", e);
        break; // sem plano, limite diário ou falha: fica a triagem
      }
      onProgress?.(0.85 + 0.15 * Math.min(1, (b + BATCH) / pick.length));
    }
    stats.second = reviewed;
  }
  // 3) Junta tudo: narrador + som + IA de visão (fontes que concordam somam confiança)
  return { events: mergeEvents(events.filter((e) => e.score >= 40), free), stats, energy };
}
