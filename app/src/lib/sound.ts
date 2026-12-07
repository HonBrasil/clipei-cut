// "Ensine uma jogada": impressão digital do som de um abate e busca de sons parecidos no vídeo.
// Tudo roda no PC (custo zero). O espectro do áudio vira 10 colunas por segundo × 32 faixas.
import { convertFileSrc } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { streamFfmpeg, workDir } from "./ffmpeg";
import type { VideoInfo } from "./types";

export const RATE = 10; // colunas por segundo
export const BANDS = 32;
const WIN = 25; // janela do exemplo: 0,5 s antes até 2 s depois
const PRE = 5;

/** Espectro normalizado (quanto cada faixa está acima do normal daquele vídeo). */
export type SoundPrint = { n: number; z: Float32Array };
/** Exemplo ensinado: as "células" mais marcantes do som [coluna, faixa, intensidade]. */
export type SoundCells = Array<[number, number, number]>;
export type PlayExample = {
  id: string;
  cells: SoundCells | null; // null = momento sem som marcante (só a imagem de referência vale)
  img: string | null; // imagem de referência (base64 JPEG) para a IA de visão
  at: string;
  from: string; // nome do vídeo de onde veio
};

const cache = new Map<string, SoundPrint | null>();

export async function soundPrint(video: VideoInfo, onProgress: (p: number) => void = () => {}): Promise<SoundPrint | null> {
  if (!video.hasAudio) return null;
  const key = `${video.path}|${video.duration}`;
  if (cache.has(key)) return cache.get(key)!;
  const dir = await workDir("som");
  const file = await join(dir, `spec_${Date.now()}.raw`);
  await streamFfmpeg(
    [
      "-y", "-i", video.path, "-vn", "-sn",
      "-filter_complex", `[0:a:0]aresample=16000,showspectrum=s=1x${BANDS}:slide=fullframe:scale=log:fscale=log:legend=0:color=intensity:fps=${RATE},format=gray[v]`,
      "-map", "[v]", "-f", "rawvideo", file,
    ],
    video.duration,
    onProgress,
    Math.max(120_000, video.duration * 150),
  );
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await (await fetch(convertFileSrc(file))).arrayBuffer());
  } catch {
    cache.set(key, null);
    return null;
  }
  const n = Math.floor(bytes.length / BANDS);
  if (n < RATE * 3) {
    cache.set(key, null);
    return null;
  }
  // mediana e desvio típico de cada faixa (por histograma: valores 0–255)
  const z = new Float32Array(n * BANDS);
  for (let b = 0; b < BANDS; b++) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) hist[bytes[i * BANDS + b]]++;
    const med = quantile(hist, n, 0.5);
    const devHist = new Uint32Array(256);
    for (let i = 0; i < n; i++) devHist[Math.min(255, Math.abs(bytes[i * BANDS + b] - med))]++;
    const mad = Math.max(2, quantile(devHist, n, 0.5));
    for (let i = 0; i < n; i++) z[i * BANDS + b] = (bytes[i * BANDS + b] - med) / mad;
  }
  const out = { n, z };
  cache.set(key, out);
  return out;
}

function quantile(hist: Uint32Array, n: number, q: number): number {
  let acc = 0;
  const target = n * q;
  for (let v = 0; v < hist.length; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

/** Pega os pontos mais marcantes do som em volta do momento t (o abate marcado). */
export function makeCells(p: SoundPrint, t: number): SoundCells | null {
  const i0 = Math.round(t * RATE) - PRE;
  const cells: SoundCells = [];
  for (let k = 0; k < WIN; k++) {
    const i = i0 + k;
    if (i < 0 || i >= p.n) continue;
    for (let b = 0; b < BANDS; b++) {
      const v = p.z[i * BANDS + b];
      if (v > 3) cells.push([k, b, Math.round(v * 10) / 10]);
    }
  }
  cells.sort((a, b) => b[2] - a[2]);
  const top = cells.slice(0, 24);
  return top.length >= 4 ? top : null;
}

function similarity(p: SoundPrint, cells: SoundCells): Float32Array {
  const total = cells.reduce((s, c) => s + c[2], 0);
  const sims = new Float32Array(Math.max(0, p.n - WIN));
  if (!total) return sims;
  for (let i = 0; i < sims.length; i++) {
    let s = 0;
    for (const [k, b, v] of cells) {
      // tolerância de ±1 coluna (0,1 s)
      let best = 0;
      for (let d = -1; d <= 1; d++) {
        const j = i + k + d;
        if (j >= 0 && j < p.n) best = Math.max(best, p.z[j * BANDS + b]);
      }
      s += Math.min(best, v);
    }
    sims[i] = s / total;
  }
  return sims;
}

/**
 * Quanto o som do exemplo se destaca do resto do vídeo (0–1). Som de abate/narrador fica alto;
 * um momento comum (só fala e música) fica baixo e não serve de exemplo.
 */
export function exampleStrength(p: SoundPrint, cells: SoundCells): number {
  const sims = Array.from(similarity(p, cells)).sort((a, b) => a - b);
  const p95 = sims[Math.floor(sims.length * 0.95)] ?? 1;
  return Math.max(0, Math.min(1, (0.9 - p95) / 0.6));
}

/** Momentos do vídeo com som parecido com o exemplo (picos separados por 5 s). */
export function findSimilar(p: SoundPrint, cells: SoundCells): Array<{ t: number; sim: number }> {
  if (!cells.length) return [];
  const sims = similarity(p, cells);
  // limite: bem acima do "normal" deste vídeo
  const sorted = Array.from(sims).sort((a, b) => a - b);
  const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
  const thr = Math.max(0.55, p95 * 1.6);
  const order = Array.from(sims.keys())
    .filter((i) => sims[i] >= thr)
    .sort((a, b) => sims[b] - sims[a]);
  const picked: number[] = [];
  for (const i of order) {
    if (picked.every((q) => Math.abs(q - i) > 5 * RATE)) picked.push(i);
    if (picked.length >= 300) break;
  }
  return picked.map((i) => ({ t: (i + PRE) / RATE, sim: sims[i] })).sort((a, b) => a.t - b.t);
}
