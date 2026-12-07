// Falas do narrador do jogo ("Double Kill", "Hat-trick", "Victory Royale"…) achadas na transcrição.
// Custo zero: a transcrição já existe. Cada fala vira uma jogada com o horário exato.
import type { GameCategory, GameEvent, Transcript } from "./types";

type Phrase = { p: string; s: number; label: string; short?: boolean };

const MOBA: Phrase[] = [
  // League of Legends / Wild Rift (inglês e português)
  { p: "first blood", s: 58, label: "First Blood" },
  { p: "primeiro abate", s: 58, label: "Primeiro abate" },
  { p: "double kill", s: 66, label: "Double Kill" },
  { p: "abate duplo", s: 66, label: "Abate duplo" },
  { p: "triple kill", s: 78, label: "Triple Kill" },
  { p: "abate triplo", s: 78, label: "Abate triplo" },
  { p: "quadra kill", s: 88, label: "Quadra Kill" },
  { p: "abate quadruplo", s: 88, label: "Abate quádruplo" },
  { p: "penta kill", s: 96, label: "Penta Kill" },
  { p: "pentakill", s: 96, label: "Penta Kill" },
  { p: "abate quintuplo", s: 96, label: "Penta Kill" },
  { p: "killing spree", s: 62, label: "Killing Spree" },
  { p: "shutdown", s: 64, label: "Shutdown" },
  { p: "fim de serie", s: 64, label: "Fim de série" },
  { p: "unstoppable", s: 70, label: "Unstoppable" },
  { p: "imparavel", s: 70, label: "Imparável" },
  { p: "dominating", s: 66, label: "Dominating" },
  { p: "dominando", s: 66, label: "Dominando" },
  { p: "godlike", s: 74, label: "Godlike" },
  { p: "legendary", s: 78, label: "Legendary" },
  { p: "lendario", s: 78, label: "Lendário" },
  { p: "ace", s: 90, label: "Ace", short: true },
  { p: "an enemy has been slain", s: 48, label: "Inimigo abatido" },
  { p: "you have slain an enemy", s: 56, label: "Você abateu um inimigo" },
  { p: "voce abateu um inimigo", s: 56, label: "Você abateu um inimigo" },
  // Dota 2
  { p: "ultra kill", s: 88, label: "Ultra Kill" },
  { p: "rampage", s: 96, label: "Rampage" },
  { p: "mega kill", s: 70, label: "Mega Kill" },
  { p: "wicked sick", s: 74, label: "Wicked Sick" },
  { p: "monster kill", s: 76, label: "Monster Kill" },
  { p: "beyond godlike", s: 82, label: "Beyond Godlike" },
  { p: "ownage", s: 70, label: "Ownage" },
  // Heroes of Newerth
  { p: "bloodlust", s: 60, label: "Bloodlust" },
  { p: "double tap", s: 66, label: "Double Tap" },
  { p: "hat trick", s: 78, label: "Hat-trick" },
  { p: "quad kill", s: 88, label: "Quad Kill" },
  { p: "annihilation", s: 96, label: "Annihilation" },
  { p: "serial killer", s: 66, label: "Serial Killer" },
  { p: "ultimate warrior", s: 70, label: "Ultimate Warrior" },
  { p: "onslaught", s: 74, label: "Onslaught" },
  { p: "savage sickness", s: 78, label: "Savage Sickness" },
  { p: "champion of newerth", s: 84, label: "Champion of Newerth" },
  { p: "smackdown", s: 64, label: "Smackdown" },
  { p: "genocide", s: 92, label: "Genocide" },
  { p: "payback", s: 58, label: "Payback" },
  // Mobile Legends
  { p: "maniac", s: 88, label: "Maniac" },
  { p: "savage", s: 96, label: "Savage", short: true },
  { p: "wiped out", s: 85, label: "Wiped Out" },
  { p: "shut down", s: 64, label: "Shutdown" },
  // objetivos e vitória
  { p: "victory", s: 85, label: "Vitória" },
  { p: "vitoria", s: 85, label: "Vitória" },
];

const FPS: Phrase[] = [
  { p: "double kill", s: 66, label: "Double Kill" },
  { p: "triple kill", s: 78, label: "Triple Kill" },
  { p: "multi kill", s: 74, label: "Multi Kill" },
  { p: "overkill", s: 84, label: "Overkill" },
  { p: "killtacular", s: 90, label: "Killtacular" },
  { p: "killing spree", s: 64, label: "Killing Spree" },
  { p: "headshot", s: 60, label: "Headshot" },
  { p: "ultra kill", s: 86, label: "Ultra Kill" },
  { p: "monster kill", s: 90, label: "Monster Kill" },
  { p: "ludicrous kill", s: 92, label: "Ludicrous Kill" },
  { p: "holy shit", s: 92, label: "Holy Shit" },
  { p: "ace", s: 90, label: "Ace", short: true },
  { p: "clutch", s: 82, label: "Clutch" },
  { p: "flawless", s: 80, label: "Flawless" },
  { p: "terrorists win", s: 62, label: "Terroristas venceram" },
  { p: "counter terrorists win", s: 62, label: "CTs venceram" },
  { p: "the bomb has been defused", s: 66, label: "Bomba desarmada" },
  { p: "victory", s: 85, label: "Vitória" },
  { p: "vitoria", s: 85, label: "Vitória" },
];

const BR: Phrase[] = [
  { p: "victory royale", s: 95, label: "Victory Royale" },
  { p: "booyah", s: 95, label: "Booyah" },
  { p: "winner winner chicken dinner", s: 95, label: "Chicken Dinner" },
  { p: "you are the champion", s: 95, label: "Campeão" },
  { p: "you are the champions", s: 95, label: "Campeões" },
  { p: "voce e o campeao", s: 95, label: "Campeão" },
  { p: "squad wipe", s: 82, label: "Squad Wipe" },
  { p: "kill leader", s: 70, label: "Kill Leader" },
  { p: "double kill", s: 66, label: "Double Kill" },
  { p: "triple kill", s: 78, label: "Triple Kill" },
  { p: "headshot", s: 60, label: "Headshot" },
];

const LUTA: Phrase[] = [
  { p: "ko", s: 80, label: "K.O.", short: true },
  { p: "knockout", s: 82, label: "Nocaute" },
  { p: "perfect", s: 86, label: "Perfect", short: true },
  { p: "fatality", s: 92, label: "Fatality" },
  { p: "brutality", s: 90, label: "Brutality" },
  { p: "flawless victory", s: 92, label: "Flawless Victory" },
  { p: "finish him", s: 72, label: "Finish Him" },
  { p: "finish her", s: 72, label: "Finish Her" },
  { p: "you win", s: 78, label: "You Win" },
  { p: "super combo", s: 70, label: "Super combo" },
];

const ESPORTES: Phrase[] = [
  { p: "golaco", s: 88, label: "Golaço" },
  { p: "gooool", s: 80, label: "Gol" },
  { p: "goool", s: 80, label: "Gol" },
  { p: "goal", s: 76, label: "Gol", short: true },
  { p: "what a goal", s: 86, label: "Golaço" },
  { p: "que golaco", s: 88, label: "Golaço" },
  { p: "touchdown", s: 80, label: "Touchdown" },
  { p: "home run", s: 80, label: "Home run" },
];

const BY_CAT: Record<GameCategory, Phrase[]> = {
  moba: MOBA,
  fps: FPS,
  br: [...BR, ...FPS.filter((p) => !p.short)],
  luta: LUTA,
  esportes: ESPORTES,
  terror: [],
  outros: [...MOBA, ...FPS, ...BR, ...LUTA].filter((p) => !p.short),
  conversa: [],
};

/** Antes destas palavras a fala é do time inimigo / contra você ("Enemy Double Kill"). */
const NEGATIVE_BEFORE = new Set(["enemy", "inimigo", "inimiga", "allied", "aliado"]);
const NEGATIVE_PHRASES = ["you have been slain", "voce foi abatido", "an ally has been slain", "um aliado foi abatido", "defeat", "derrota"];

const norm = (w: string) =>
  w
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");

function lev(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      best = Math.min(best, cur[j]);
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

/** Aceita pequenos erros da transcrição ("hatrick", "dubble kill") em falas longas. */
function close(said: string, target: string): boolean {
  if (said === target) return true;
  const max = target.length >= 10 ? 2 : target.length >= 7 ? 1 : 0;
  return max > 0 && lev(said, target, max) <= max;
}

export function announcerEvents(t: Transcript | undefined, cat: GameCategory | undefined): GameEvent[] {
  if (!t || !cat) return [];
  const phrases = BY_CAT[cat] ?? [];
  if (!phrases.length || !t.words.length) return [];
  const words = t.words.map((w) => norm(w.word));
  const compact = phrases.map((p) => ({ ...p, c: p.p.replace(/ /g, ""), n: p.p.split(" ").length }));
  const negatives = NEGATIVE_PHRASES.map((p) => p.replace(/ /g, ""));
  const out: GameEvent[] = [];
  for (let i = 0; i < words.length; i++) {
    if (!words[i]) continue;
    // juntando 1–4 palavras seguidas: "hat trick" / "hattrick" / "hat-trick" viram a mesma coisa
    let joined = "";
    for (let n = 1; n <= 4 && i + n <= words.length; n++) {
      joined += words[i + n - 1];
      if (negatives.some((neg) => close(joined, neg))) break;
      const hit =
        compact.find((p) => (p.short ? n === 1 : true) && joined === p.c) ?? // igual primeiro ("quad kill" ≠ "quadra kill")
        compact.find((p) => !p.short && Math.abs(p.n - n) <= 1 && close(joined, p.c));
      if (!hit) continue;
      // fala curta ("ace", "ko", "savage") só vale dita sozinha, com pausa antes e depois (narrador), não no meio de uma frase
      if (hit.short) {
        const gapBefore = i > 0 ? t.words[i].start - t.words[i - 1].end : 9;
        const gapAfter = i + 1 < t.words.length ? t.words[i + 1].start - t.words[i].end : 9;
        if (gapBefore < 0.35 || gapAfter < 0.35) break;
      }
      if (i > 0 && NEGATIVE_BEFORE.has(words[i - 1])) break;
      const at = t.words[i].start;
      const prev = out[out.length - 1];
      if (prev && at - prev.t < 3) {
        if (hit.s > prev.score) out[out.length - 1] = { t: at, score: hit.s, type: "narrador", label: hit.label };
      } else {
        out.push({ t: at, score: hit.s, type: "narrador", label: hit.label });
      }
      break;
    }
  }
  return out;
}

/** Junta jogadas de fontes diferentes (narrador, som, IA de visão) que caem no mesmo momento. */
export function mergeEvents(...lists: GameEvent[][]): GameEvent[] {
  const all = lists.flat().sort((a, b) => a.t - b.t);
  const out: GameEvent[] = [];
  const rank = (e: GameEvent) => (e.type === "narrador" ? 1 : e.type === "som" ? 0 : 2); // rótulo da IA de visão é o mais descritivo
  for (const e of all) {
    const last = out[out.length - 1];
    if (last && e.t - last.t <= 4) {
      const score = Math.min(99, Math.max(last.score, e.score) + 5); // duas fontes concordando = mais confiança
      const best = rank(e) > rank(last) ? e : last;
      out[out.length - 1] = { ...best, t: Math.min(last.t, e.t), score };
    } else out.push({ ...e });
  }
  return out;
}
