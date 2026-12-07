// Conversa com o servidor do Clipei Cut (Supabase Edge Functions).
// As chaves das IAs ficam só no servidor, nunca dentro do app.
import type { Reaction } from "./reaction";
import { readFile } from "@tauri-apps/plugin-fs";
import { supabase } from "./supabase";
import type { AudioChunk } from "./ffmpeg";
import type { Clip, GameEvent, PostCopy, Prefs, Segment, Transcript, Word } from "./types";

export class ApiError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

export async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data.session?.access_token;
  if (!token) throw new ApiError("nao_autenticado", "Faça login novamente.");
  return {
    Authorization: `Bearer ${token}`,
    apikey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
  };
}

export function fnUrl(name: string): string {
  return `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/${name}`;
}

export async function parse(res: Response): Promise<any> {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const code = body?.error?.code ?? `http_${res.status}`;
    const msg = body?.error?.message ?? "Falha ao falar com o servidor.";
    throw new ApiError(code, msg);
  }
  return body;
}

async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let last: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      last = e;
      if (e instanceof ApiError && ["sem_creditos", "nao_autenticado", "muito_grande"].includes(e.code)) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw last;
}

export async function transcribe(
  chunks: AudioChunk[],
  language: string,
  onProgress?: (p: number) => void,
  onCredits?: (remaining: number) => void,
): Promise<Transcript> {
  const segments: Segment[] = [];
  const words: Word[] = [];
  let duration = 0;

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const bytes = await readFile(c.path);
    const data = await withRetry(async () => {
      const form = new FormData();
      form.append("file", new Blob([bytes], { type: "audio/ogg" }), `parte_${i}.ogg`);
      form.append("duration", String(Math.max(1, c.end - c.start)));
      form.append("language", language);
      const res = await fetch(fnUrl("transcribe"), { method: "POST", headers: await authHeaders(), body: form });
      return parse(res);
    });
    for (const s of data.segments as Segment[]) segments.push({ ...s, start: s.start + c.start, end: s.end + c.start });
    for (const w of data.words as Word[]) words.push({ ...w, start: w.start + c.start, end: w.end + c.start });
    duration = Math.max(duration, c.end);
    onCredits?.(data.remaining);
    onProgress?.((i + 1) / chunks.length);
  }

  return { segments, words, duration };
}

/** Pede à IA os melhores momentos, em janelas de ~40 min para vídeos longos. */
export async function findClips(
  t: Transcript,
  prefs: Prefs,
  onProgress?: (p: number) => void,
  perHour = 8,
  opts: { paid?: boolean; exclude?: Clip[]; count?: number | null; events?: GameEvent[]; reactions?: Reaction[] } = {},
): Promise<Clip[]> {
  const reactions = opts.reactions ?? [];
  const total = Math.max(1, (t.segments[t.segments.length - 1]?.end ?? 0) - (t.segments[0]?.start ?? 0));
  const count = opts.paid ? (opts.count ?? prefs.count ?? null) : null;
  const exclude = opts.exclude ?? [];
  const WINDOW = 40 * 60;
  const windows: Segment[][] = [];
  let cur: Segment[] = [];
  let winStart = t.segments[0]?.start ?? 0;
  for (const s of t.segments) {
    if (s.start - winStart > WINDOW && cur.length) {
      windows.push(cur);
      // pequena sobreposição para não perder momentos na divisa
      cur = cur.filter((x) => x.start > s.start - 60);
      winStart = cur[0]?.start ?? s.start;
    }
    cur.push(s);
  }
  if (cur.length) windows.push(cur);

  const all: Clip[] = [];
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const span = w[w.length - 1].end - w[0].start;
    const maxClips = count
      ? Math.min(20, Math.max(1, Math.ceil((count * span) / total)))
      : Math.min(20, Math.max(3, Math.round((span / 3600) * perHour)));
    const data = await withRetry(async () => {
      const res = await fetch(fnUrl("analyze"), {
        method: "POST",
        headers: { ...(await authHeaders()), "Content-Type": "application/json" },
        body: JSON.stringify({
          lines: w.map((s) => ({ s: s.start, e: s.end, t: s.text })),
          minSec: prefs.minSec,
          maxSec: prefs.maxSec,
          maxClips,
          exact: Boolean(count),
          exclude: [...exclude, ...all].filter((c) => c.end > w[0].start && c.start < w[w.length - 1].end).map((c) => ({ s: c.start, e: c.end })),
          category: prefs.category ?? null,
          events: (opts.events ?? [])
            .filter((e) => e.t >= w[0].start - 5 && e.t <= w[w.length - 1].end + 5)
            .slice(0, 150)
            .map((e) => ({ t: Math.round(e.t), score: e.score, type: e.type, label: e.label })),
          reactions: reactions
            .filter((r) => r.t >= w[0].start && r.t <= w[w.length - 1].end)
            .slice(0, 80)
            .map((r) => ({ t: Math.round(r.t), score: r.score, why: r.why })),
        }),
      });
      return parse(res);
    });
    for (const c of data.clips as Omit<Clip, "id">[]) {
      if ([...all, ...exclude].some((o) => c.start < o.end - 2 && c.end > o.start + 2)) continue;
      const clip: Clip = { ...snapToWords(c, t.words), id: `${Math.round(c.start * 10)}` };
      // Jogada vista na tela dentro do clipe: só marca (a nota da fala não é inflada)
      const ev = (opts.events ?? []).filter((e) => e.t >= clip.start - 1 && e.t <= clip.end + 1).sort((a, b) => b.score - a.score)[0];
      if (ev) clip.game = { type: ev.type, label: ev.label, score: ev.score };
      // Reação forte do criador dentro do clipe: reforça um pouco a nota
      const r = strongestReaction(reactions, clip.start, clip.end);
      if (r) {
        clip.reaction = r.why;
        clip.score = Math.min(99, clip.score + Math.round(r.score * 0.1));
      }
      clip.kind = ev && ev.score >= 55 && r ? "combo" : "fala";
      all.push(clip);
    }
    onProgress?.((i + 1) / windows.length);
  }
  // Jogadas que nenhum clipe de fala pegou viram uma lista à parte
  const plays = clipsFromEvents(opts.events ?? [], prefs, t, [...all, ...exclude], 55, reactions);
  // Mistura por vagas (foco escolhido) — Plano Grátis: no máximo 3; quantidade escolhida: corta no número pedido
  return mixClips(all, plays, prefs.focus ?? "equilibrado", opts.paid ? (count ?? null) : 3, exclude.reduce((m, c) => Math.max(m, (c.rank ?? -1) + 1), 0));
}

function strongestReaction(rs: Reaction[], start: number, end: number): Reaction | undefined {
  return rs.filter((r) => r.t >= start - 1 && r.t <= end).sort((a, b) => b.score - a.score)[0];
}

/** Fração das vagas para jogadas em cada foco. */
const PLAY_SHARE = { falas: 0.2, equilibrado: 0.5, jogadas: 0.7 } as const;

/**
 * Mistura clipes de fala e de jogada por vagas. Combos (jogada + reação) vêm primeiro.
 * A ordem segue a proporção do foco; sem limite de quantidade, nenhum clipe de fala é descartado.
 */
export function mixClips(speech: Clip[], plays: Clip[], focus: keyof typeof PLAY_SHARE, limit: number | null, rankFrom = 0): Clip[] {
  const byScore = (a: Clip, b: Clip) => b.score - a.score;
  const combos = [...speech, ...plays].filter((c) => c.kind === "combo").sort(byScore);
  const S = speech.filter((c) => c.kind !== "combo").sort(byScore);
  let P = plays.filter((c) => c.kind !== "combo").sort(byScore);
  let share: number = PLAY_SHARE[focus];
  if (!P.length) share = 0;
  if (!S.length) share = 1;
  // Sem limite: nunca corta fala; só evita uma enxurrada de jogadas quando o foco não é jogada
  if (limit === null && share > 0 && share < 0.7) {
    P = P.slice(0, Math.max(3, Math.ceil(((S.length * share) / (1 - share)) * 1.5)));
  }
  const out: Clip[] = [...combos];
  let nPlay = combos.length;
  while (S.length || P.length) {
    const wantPlay = P.length && (!S.length || nPlay / Math.max(1, out.length) < share);
    const next = wantPlay ? P.shift()! : S.shift()!;
    if (wantPlay) nPlay++;
    out.push(next);
  }
  const final = limit === null ? out : out.slice(0, limit);
  return final.map((c, i) => ({ ...c, rank: rankFrom + i }));
}

/** Ajusta início/fim para não cortar palavras no meio (só se houver fala perto da borda). */
function snapToWords<T extends { start: number; end: number }>(c: T, words: Word[]): T {
  const first = words.find((w) => w.end > c.start - 0.3);
  let last: Word | undefined;
  for (const w of words) {
    if (w.start < c.end + 0.3) last = w;
    else break;
  }
  // Jogada sem fala: não puxa o corte para longe
  const start = first && Math.abs(first.start - c.start) <= 1.5 ? Math.max(0, first.start - 0.15) : c.start;
  const end = last && last.end > start && Math.abs(last.end - c.end) <= 1.5 ? last.end + 0.25 : c.end;
  return { ...c, start, end };
}

/** Palavras do clipe com tempos relativos ao início dele (para a legenda). */
export function wordsForClip(words: Word[], clip: { start: number; end: number }): Word[] {
  return words
    .filter((w) => w.end > clip.start && w.start < clip.end)
    .map((w) => ({ word: w.word, start: w.start - clip.start, end: w.end - clip.start }));
}

/** Título, descrição e hashtags para o post (planos pagos). */
export async function generatePost(clip: Clip, words: Word[]): Promise<PostCopy> {
  const text = words
    .filter((w) => w.end > clip.start && w.start < clip.end)
    .map((w) => w.word)
    .join(" ");
  const res = await fetch(fnUrl("post-copy"), {
    method: "POST",
    headers: { ...(await authHeaders()), "Content-Type": "application/json" },
    body: JSON.stringify({ text, title: clip.title }),
  });
  return parse(res);
}

/** Clipes a partir de jogadas vistas na tela (sem chamar a IA de texto de novo). */
export function clipsFromEvents(
  events: GameEvent[],
  prefs: Prefs,
  t: Transcript,
  taken: Array<{ start: number; end: number }>,
  minScore: number,
  reactions: Reaction[] = [],
): Clip[] {
  const out: Clip[] = [];
  const target = (prefs.minSec + prefs.maxSec) / 2;
  for (const ev of [...events].filter((e) => e.score >= minScore).sort((a, b) => b.score - a.score)) {
    const busy = [...taken, ...out];
    if (busy.some((o) => ev.t >= o.start - 2 && ev.t <= o.end + 2)) continue;
    // reação do criador logo depois da jogada (até 10 s): o clipe vai até ela
    const r = reactions.filter((x) => x.t >= ev.t - 2 && x.t <= ev.t + 10).sort((a, b) => b.score - a.score)[0];
    let start = Math.max(0, ev.t - target * 0.6);
    let end = start + target;
    if (r && r.t + 3 > end) {
      end = Math.min(r.t + 3, start + prefs.maxSec);
      start = Math.max(0, Math.min(start, end - target));
    }
    const c = snapToWords({ start, end }, t.words);
    if (busy.some((o) => c.start < o.end - 2 && c.end > o.start + 2)) continue;
    const label = ev.label || ev.type;
    out.push({
      ...c,
      id: `${Math.round(c.start * 10)}`,
      title: label.charAt(0).toUpperCase() + label.slice(1),
      score: Math.min(99, ev.score + (r ? Math.round(r.score * 0.12) : 0)),
      reason: `🎮 ${ev.type}`,
      hook: "",
      game: { type: ev.type, label: ev.label, score: ev.score },
      kind: r ? "combo" : "jogada",
      reaction: r?.why,
    });
  }
  return out;
}
