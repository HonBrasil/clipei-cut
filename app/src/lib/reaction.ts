// Picos de reação do criador: risada, grito, "NÃO ACREDITO", voz bem mais alta que o normal dele.
// Custo zero: usa a transcrição e o volume por segundo (medido no PC).
import type { Transcript } from "./types";

export type Reaction = { t: number; score: number; why: string };

const norm = (w: string) =>
  w
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");

const LAUGH = /^(k{3,}|(ha){2,}h?|(he){2,}|(hi){2,}|(rs){2,}|risos?|risadas?|kkk\w*)$/;

// interjeições fortes (uma palavra) e expressões (palavras juntas, sem espaço)
const WORDS: Record<string, number> = {
  caralho: 18, porra: 14, puta: 12, nossa: 14, caraca: 16, carai: 16, eita: 14, uau: 16, wow: 14, socorro: 20,
  absurdo: 18, insano: 18, irado: 14, monstro: 14, inacreditavel: 22, jesus: 14, mds: 16, vixe: 14, oxe: 12,
  meudeus: 22, naoacredito: 26, queisso: 18, olhaisso: 18, quejogada: 24, quelance: 22, vaivaivai: 18,
  naonaonao: 20, simsimsim: 16, ganhamos: 20, ganhei: 16, perdemos: 14, matei: 14, morri: 12, fodase: 12,
};
const PHRASES = Object.keys(WORDS).filter((k) => WORDS[k] > 0);

/**
 * Pontua cada segundo pela "energia" da fala e devolve os picos (separados por 8 s).
 * energy: volume por segundo em dB (opcional; sem ele usa só o texto).
 */
export function reactionMoments(t: Transcript | undefined, energy: number[] | null = null): Reaction[] {
  if (!t || t.words.length < 10) return [];
  const words = t.words;
  const dur = Math.ceil(words[words.length - 1].end) + 1;
  const sec = new Float32Array(dur);
  const why: string[] = new Array(dur).fill("");
  const mark = (s: number, v: number, w: string) => {
    const i = Math.max(0, Math.min(dur - 1, Math.floor(s)));
    sec[i] += v;
    if (!why[i] || v >= 20) why[i] = w;
  };

  // volume normal da fala desse criador (mediana do volume nos segundos com fala)
  let speechMed = -30;
  if (energy && energy.length) {
    const vals = words.map((w) => energy[Math.floor(w.start)]).filter((v) => v !== undefined && v > -80).sort((a, b) => a - b);
    if (vals.length) speechMed = vals[Math.floor(vals.length / 2)];
  }
  // ritmo normal (palavras por segundo)
  const rate = new Float32Array(dur);
  for (const w of words) rate[Math.min(dur - 1, Math.floor(w.start))]++;
  const rated = Array.from(rate).filter((r) => r > 0).sort((a, b) => a - b);
  const rateMed = rated.length ? rated[Math.floor(rated.length / 2)] : 2;

  for (let i = 0; i < words.length; i++) {
    const raw = words[i].word;
    const w = norm(raw);
    if (!w) continue;
    const at = words[i].start;
    if (LAUGH.test(w)) mark(at, 40, "risada");
    if (WORDS[w]) mark(at, WORDS[w], "reação");
    // expressões de 2–3 palavras ("não acredito", "meu deus", "que jogada")
    let joined = w;
    for (let n = 1; n <= 2 && i + n < words.length; n++) {
      joined += norm(words[i + n].word);
      if (PHRASES.includes(joined) && joined.length > 5) mark(at, WORDS[joined], "reação");
    }
    if (/!/.test(raw)) mark(at, 8, "exclamação");
    if (raw.length >= 4 && raw === raw.toUpperCase() && /[A-ZÀ-Ú]/.test(raw)) mark(at, 12, "grito");
    // mesma palavra 3x seguidas em ~2 s ("não não não", "vai vai vai")
    if (i >= 2 && norm(words[i - 1].word) === w && norm(words[i - 2].word) === w && at - words[i - 2].start < 2.5) mark(at, 18, "repetição");
    // voz bem acima do normal
    if (energy) {
      const v = energy[Math.floor(at)];
      if (v !== undefined) {
        const d = v - speechMed;
        if (d > 10) mark(at, 6, "voz alta");
        else if (d > 6) mark(at, 3, "voz alta");
      }
    }
  }
  // falando muito mais rápido que o normal
  for (let s = 0; s < dur; s++) if (rate[s] >= Math.max(4, rateMed * 1.8)) mark(s, 6, "fala acelerada");

  // janela de 4 s (uma reação dura alguns segundos)
  const win = new Float32Array(dur);
  for (let s = 0; s < dur; s++) {
    let v = 0;
    for (let k = 0; k < 4 && s + k < dur; k++) v += sec[s + k];
    win[s] = v;
  }
  // limite relativo ao vídeo inteiro: quem fala "nossa" toda hora precisa de mais para contar como pico
  const sorted = Array.from(win).sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  const thr = Math.max(30, p95);
  const order = Array.from(win.keys())
    .filter((s) => win[s] >= thr)
    .sort((a, b) => win[b] - win[a]);
  const out: Reaction[] = [];
  const maxN = Math.max(5, Math.round((dur / 3600) * 40));
  for (const s of order) {
    if (out.some((o) => Math.abs(o.t - s) < 8)) continue;
    const PRI = ["risada", "grito", "repetição", "reação", "voz alta", "exclamação", "fala acelerada"];
    let w = "";
    for (let k = 0; k < 4 && s + k < dur; k++) if (why[s + k] && (!w || PRI.indexOf(why[s + k]) < PRI.indexOf(w))) w = why[s + k];
    out.push({ t: s, score: Math.min(100, Math.round(win[s] * 1.4)), why: w || "reação" });
    if (out.length >= maxN) break;
  }
  return out.sort((a, b) => a.t - b.t);
}
