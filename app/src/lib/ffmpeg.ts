// Tudo que mexe em vídeo roda localmente com o FFmpeg empacotado no app.
import { Command, type Child } from "@tauri-apps/plugin-shell";
import { gameArea } from "./area";
import { readTextFile, mkdir, remove, exists } from "@tauri-apps/plugin-fs";
import { appCacheDir, join } from "@tauri-apps/api/path";
import { layoutSize, type Clip, type Layout, type Rect, type VideoInfo } from "./types";
import type { Quality } from "./settings";

type RunResult = { code: number | null; stdout: string; stderr: string };

export async function run(bin: "ffmpeg" | "ffprobe", args: string[], cwd?: string): Promise<RunResult> {
  const out = await Command.sidecar(`binaries/${bin}`, args, cwd ? { cwd } : undefined).execute();
  return { code: out.code, stdout: out.stdout, stderr: out.stderr };
}

/** Roda o FFmpeg reportando o progresso (0 a 1) com base na duração esperada. */
export async function runWithProgress(
  args: string[],
  expectedSec: number,
  onProgress?: (p: number) => void,
  cwd?: string,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) throw new CancelledError();
  const cmd = Command.sidecar("binaries/ffmpeg", ["-hide_banner", "-nostats", "-progress", "pipe:1", ...args], cwd ? { cwd } : undefined);
  let errTail = "";
  await new Promise<void>((resolve, reject) => {
    cmd.stdout.on("data", (line: string) => {
      const m = /^out_time_us=(\d+)/.exec(line.trim()) ?? /^out_time_ms=(\d+)/.exec(line.trim());
      if (m && onProgress && expectedSec > 0) onProgress(Math.min(1, Number(m[1]) / 1e6 / expectedSec));
    });
    cmd.stderr.on("data", (line: string) => {
      errTail = (errTail + "\n" + line).slice(-4000);
    });
    cmd.on("close", ({ code }) => {
      if (signal?.aborted) reject(new CancelledError());
      else if (code === 0) {
        onProgress?.(1);
        resolve();
      } else {
        console.error(errTail);
        reject(new Error(`O FFmpeg falhou (código ${code}). ${lastLine(errTail)}`));
      }
    });
    cmd.on("error", (e) => reject(new Error(String(e))));
    cmd
      .spawn()
      .then((child) => signal?.addEventListener("abort", () => child.kill().catch(() => {}), { once: true }))
      .catch(reject);
  });
}

export class CancelledError extends Error {
  constructor() {
    super("Exportação cancelada.");
  }
}

function lastLine(s: string): string {
  return s.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
}

export async function workDir(name: string): Promise<string> {
  const base = await appCacheDir();
  const dir = await join(base, name);
  if (await exists(dir)) await remove(dir, { recursive: true });
  await mkdir(dir, { recursive: true });
  return dir;
}

export async function probe(path: string): Promise<VideoInfo> {
  const r = await run("ffprobe", ["-v", "error", "-print_format", "json", "-show_streams", "-show_format", path]);
  if (r.code !== 0) throw new Error("Não consegui ler esse vídeo. O arquivo pode estar corrompido ou em um formato não suportado.");
  const data = JSON.parse(r.stdout);
  const streams = (data.streams ?? []) as Array<Record<string, unknown>>;
  const v = streams.find((s) => s.codec_type === "video");
  const a = streams.find((s) => s.codec_type === "audio");
  if (!v) throw new Error("Esse arquivo não tem imagem de vídeo.");
  const [num, den] = String(v.avg_frame_rate ?? "30/1").split("/").map(Number);
  const name = path.split(/[\\/]/).pop() ?? "video";
  return {
    path,
    name,
    duration: Number(data.format?.duration ?? v.duration ?? 0),
    width: Number(v.width),
    height: Number(v.height),
    fps: den ? num / den : 30,
    hasAudio: Boolean(a),
  };
}

export type AudioChunk = { path: string; start: number; end: number };

/**
 * Extrai só o áudio (mono, 16 kHz, Opus 24 kbps) em pedaços de 10 minutos.
 * Uma live de 3 h vira ~30 MB no total — é isso que vai para a IA, nunca o vídeo.
 */
export async function extractAudioChunks(
  video: VideoInfo,
  onProgress?: (p: number) => void,
  chunkSec = 600,
): Promise<AudioChunk[]> {
  const dir = await workDir("audio");
  await runWithProgress(
    [
      "-y", "-i", video.path, "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libopus", "-b:a", "24k",
      "-f", "segment", "-segment_time", String(chunkSec), "-reset_timestamps", "1",
      "-segment_list", "list.csv", "-segment_list_type", "csv",
      "chunk_%03d.ogg",
    ],
    video.duration,
    onProgress,
    dir,
  );
  const csv = await readTextFile(await join(dir, "list.csv"));
  const chunks: AudioChunk[] = [];
  for (const line of csv.split(/\r?\n/)) {
    const [file, s, e] = line.split(",");
    if (!file || !e) continue;
    chunks.push({ path: await join(dir, file), start: Number(s), end: Number(e) });
  }
  return chunks;
}

/** Tira alguns quadros espalhados pelo vídeo para detectar a webcam. */
export async function extractFrames(video: VideoInfo, count = 8): Promise<string[]> {
  const dir = await workDir("frames");
  const paths: string[] = [];
  for (let i = 0; i < count; i++) {
    const t = (video.duration * (i + 1)) / (count + 1);
    const file = `frame_${i}.jpg`;
    const r = await run(
      "ffmpeg",
      ["-y", "-hide_banner", "-loglevel", "error", "-ss", t.toFixed(2), "-i", video.path, "-frames:v", "1", "-vf", "scale=640:-2", "-q:v", "3", file],
      dir,
    );
    if (r.code === 0) paths.push(await join(dir, file));
  }
  if (paths.length === 0) throw new Error("Não consegui tirar imagens do vídeo.");
  return paths;
}

// ---------- Exportação ----------

export type Encoder = "h264_nvenc" | "h264_qsv" | "h264_amf" | "libx264";

const ENCODER_KEY = "clipei-encoder";

/** Descobre a placa de vídeo uma vez e guarda o resultado. */
export async function detectEncoder(useGpu = true, force = false): Promise<Encoder> {
  if (!useGpu) return "libx264";
  if (force) localStorage.removeItem(ENCODER_KEY);
  const cached = localStorage.getItem(ENCODER_KEY) as Encoder | null;
  if (cached) return cached;
  for (const enc of ["h264_nvenc", "h264_qsv", "h264_amf"] as Encoder[]) {
    const r = await run("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=black:s=640x360:d=0.2",
      "-c:v", enc, "-f", "null", "-",
    ]);
    if (r.code === 0) {
      localStorage.setItem(ENCODER_KEY, enc);
      return enc;
    }
  }
  localStorage.setItem(ENCODER_KEY, "libx264");
  return "libx264";
}

export function encoderLabel(e: Encoder): string {
  return { h264_nvenc: "Placa NVIDIA", h264_qsv: "Intel Quick Sync", h264_amf: "Placa AMD", libx264: "Processador (CPU)" }[e];
}

function encoderArgs(e: Encoder): string[] {
  switch (e) {
    case "h264_nvenc":
      return ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", "-cq", "21", "-b:v", "0", "-pix_fmt", "yuv420p"];
    case "h264_qsv":
      return ["-c:v", "h264_qsv", "-global_quality", "22"];
    case "h264_amf":
      return ["-c:v", "h264_amf", "-quality", "balanced", "-rc", "cqp", "-qp_i", "20", "-qp_p", "22"];
    default:
      return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "21", "-pix_fmt", "yuv420p"];
  }
}

const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);

export type EmojiOverlay = { file: string; start: number; end: number; x: number; y: number; size: number };
export type Effects = {
  keeps?: Array<[number, number]>; // trechos mantidos (cortes de silêncio/vícios), relativos ao clipe
  zoom?: Array<[number, number]>; // momentos de zoom (linha do tempo final)
  zoomExpr?: string; // curva de zoom pronta (expressão do FFmpeg)
  emojis?: EmojiOverlay[]; // emojis por cima do vídeo (linha do tempo final)
  speakers?: [Rect, Rect] | null; // podcast: área de cada pessoa
  game?: Rect | null; // área do jogo escolhida pelo usuário
  logo?: { file: string; x: number; y: number; w: number; opacity: number } | null; // kit da marca
};

/** Monta o filtro de imagem para cada layout. Saída 1080x1920 (vertical) ou 1920x1080. */
export function buildFilter(
  video: VideoInfo,
  layout: Layout,
  webcam: Rect | null | undefined,
  assFile: string | null,
  quality: Quality = "1080p60",
  fx: Effects = {},
): string {
  const W = video.width;
  const H = video.height;
  const fps = quality === "1080p60" ? (video.fps > 60.5 ? ",fps=60" : "") : video.fps > 30.5 ? ",fps=30" : "";
  const size = layoutSize(layout);
  const down = quality === "720p30" ? `,scale=${(size.w * 2) / 3}:${(size.h * 2) / 3}` : "";

  // Cortes: mantém só os trechos escolhidos e junta tudo sem buracos
  const cut = fx.keeps && fx.keeps.length > 0;
  const src = cut ? `[0:v]select=${selectFrom(fx.keeps!)},setpts=N/(FRAME_RATE*TB),` : "[0:v]";
  // Zoom dinâmico (aproxima o centro da imagem nos momentos fortes)
  const zr = (fx.zoom?.length ?? 0) > 0 && fx.zoomExpr ? (fx.zoomExpr as string) : null;
  const zoom = (w: number, h: number) =>
    zr ? `,zoompan=z=${zr}:x=iw/2-(iw/zoom/2):y=ih/2-(ih/zoom/2):d=1:s=${w}x${h}:fps=${video.fps.toFixed(3)}` : "";

  let base: string;
  if (layout === "wide") {
    base = `${src}scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1${zoom(1920, 1080)}[base]`;
  } else if (layout === "square" && fx.speakers) {
    // Podcast em 1:1: as duas pessoas lado a lado
    const [a, b] = fx.speakers.map((r) => coverRect(r, 540 / 1080, W, H));
    base =
      `${src}split=2[p1][p2];` +
      `[p1]crop=${a.w}:${a.h}:${a.x}:${a.y},scale=540:1080,setsar=1${zoom(540, 1080)}[s1];` +
      `[p2]crop=${b.w}:${b.h}:${b.x}:${b.y},scale=540:1080,setsar=1${zoom(540, 1080)}[s2];` +
      `[s1][s2]hstack=inputs=2[base]`;
  } else if (layout === "square") {
    const g = gameArea(fx.game, 1, W, H);
    base = `${src}crop=${g.w}:${g.h}:${g.x}:${g.y},scale=1080:1080,setsar=1${zoom(1080, 1080)}[base]`;
  } else if (layout === "podcast" && fx.speakers) {
    // Podcast em 9:16: uma pessoa em cima e outra embaixo
    const [a, b] = fx.speakers.map((r) => coverRect(r, 1080 / 960, W, H));
    base =
      `${src}split=2[p1][p2];` +
      `[p1]crop=${a.w}:${a.h}:${a.x}:${a.y},scale=1080:960,setsar=1${zoom(1080, 960)}[s1];` +
      `[p2]crop=${b.w}:${b.h}:${b.x}:${b.y},scale=1080:960,setsar=1${zoom(1080, 960)}[s2];` +
      `[s1][s2]vstack=inputs=2[base]`;
  } else if (layout === "cam-top" && webcam) {
    const cw = even(Math.min(webcam.w, W));
    const ch = even(Math.min(webcam.h, H));
    const cx = even(Math.max(0, Math.min(W - cw, webcam.x)));
    const cy = even(Math.max(0, Math.min(H - ch, webcam.y)));
    const g = gameArea(fx.game, 1080 / 1200, W, H);
    // No layout com webcam, o zoom vai no rosto (reação), não no jogo
    base =
      `${src}split=2[c][g];` +
      `[c]crop=${cw}:${ch}:${cx}:${cy},scale=1080:720:force_original_aspect_ratio=increase,crop=1080:720,setsar=1${zoom(1080, 720)}[cam];` +
      `[g]crop=${g.w}:${g.h}:${g.x}:${g.y},scale=1080:1200:force_original_aspect_ratio=increase,crop=1080:1200,setsar=1${zr ? `,fps=${video.fps.toFixed(3)}` : ""}[game];` +
      `[cam][game]vstack=inputs=2[base]`;
  } else {
    // Só gameplay (ou cam-top sem webcam detectada): recorte central 9:16
    const g = gameArea(fx.game, 9 / 16, W, H);
    base = `${src}crop=${g.w}:${g.h}:${g.x}:${g.y},scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1${zoom(1080, 1920)}[base]`;
  }

  // Legenda (fontes copiadas para a pasta "fonts" ao lado do .ass)
  let chain = base;
  let cur = "[base]";
  if (assFile) {
    chain += `;${cur}subtitles=${assFile}:fontsdir=fonts[sb]`;
    cur = "[sb]";
  }
  // Logo da marca (primeira entrada extra, se houver)
  let next = 1;
  if (fx.logo) {
    chain +=
      `;[${next}:v]scale=${even(fx.logo.w)}:-2,format=rgba,colorchannelmixer=aa=${(fx.logo.opacity / 100).toFixed(2)}[lg]` +
      `;${cur}[lg]overlay=x=${Math.round(fx.logo.x)}:y=${Math.round(fx.logo.y)}[lo]`;
    cur = "[lo]";
    next++;
  }
  // Emojis por cima da legenda (as entradas seguintes)
  (fx.emojis ?? []).forEach((e, i) => {
    chain +=
      `;[${next + i}:v]scale=${e.size}:${e.size}[em${i}]` +
      `;${cur}[em${i}]overlay=x=${Math.round(e.x)}:y=${Math.round(e.y)}:enable=between(t\\,${e.start.toFixed(2)}\\,${e.end.toFixed(2)})[o${i}]`;
    cur = `[o${i}]`;
  });
  chain += `;${cur}null${down}${fps}[v]`;
  return chain;
}

/** Área de recorte com a proporção pedida, centrada na área da pessoa e dentro do vídeo. */
function coverRect(r: Rect, aspect: number, W: number, H: number): Rect {
  let w = r.w;
  let h = r.h;
  if (w / h > aspect) w = h * aspect;
  else h = w / aspect;
  w = Math.min(w, W);
  h = Math.min(h, H);
  const cx = r.x + r.w / 2;
  const cy = r.y + r.h / 2;
  const x = Math.max(0, Math.min(W - w, cx - w / 2));
  const y = Math.max(0, Math.min(H - h, cy - h / 2));
  return { x: even(x), y: even(y), w: even(w), h: even(h) };
}

function selectFrom(keeps: Array<[number, number]>): string {
  return keeps.map(([a, b]) => `between(t\\,${a.toFixed(3)}\\,${b.toFixed(3)})`).join("+");
}

export async function exportClip(opts: {
  video: VideoInfo;
  clip: Clip;
  layout: Layout;
  webcam: Rect | null | undefined;
  workDir: string; // onde está o arquivo .ass (relativo)
  assFile: string | null;
  outPath: string;
  encoder: Encoder;
  quality?: Quality;
  beeps?: Array<[number, number]>; // trechos para bipar (linha do tempo final)
  fx?: Effects;
  signal?: AbortSignal;
  onProgress?: (p: number) => void;
}): Promise<void> {
  const { video, clip, layout, webcam, assFile, outPath, encoder, onProgress } = opts;
  const len = clip.end - clip.start;
  const fx = opts.fx ?? {};
  const cut = fx.keeps && fx.keeps.length > 0;
  const outLen = cut ? fx.keeps!.reduce((n, [a, b]) => n + (b - a), 0) : len;
  let filter = buildFilter(video, layout, webcam, assFile, opts.quality, fx);
  let audioMap = ["-map", "0:a:0?"];
  if (video.hasAudio) {
    let aIn = "[0:a:0]";
    if (cut) {
      filter += `;[0:a:0]aselect=${selectFrom(fx.keeps!)},asetpts=N/SR/TB[ak]`;
      aIn = "[ak]";
      audioMap = ["-map", "[ak]"];
    }
    if (opts.beeps?.length) {
      filter += ";" + beepFilter(opts.beeps, outLen, aIn);
      audioMap = ["-map", "[a]"];
    }
  }
  const emojiInputs = [...(fx.logo ? ["-i", fx.logo.file] : []), ...(fx.emojis ?? []).flatMap((e) => ["-i", e.file])];
  const args = [
    "-y",
    "-ss", clip.start.toFixed(3), "-t", len.toFixed(3), "-i", video.path,
    ...emojiInputs,
    "-filter_complex", filter, "-map", "[v]",
    ...(video.hasAudio ? [...audioMap, "-c:a", "aac", "-b:a", "160k"] : []),
    ...encoderArgs(encoder),
    "-movflags", "+faststart",
    outPath,
  ];
  try {
    await runWithProgress(args, outLen, onProgress, opts.workDir, opts.signal);
  } catch (err) {
    // Se a placa de vídeo falhar, tenta de novo pelo processador
    if (encoder !== "libx264" && !(err instanceof CancelledError)) {
      localStorage.setItem(ENCODER_KEY, "libx264");
      await exportClip({ ...opts, encoder: "libx264" });
      return;
    }
    throw err;
  }
}

/** Capa do clipe: um quadro no formato final, com o título por cima (JPG). */
export async function exportCover(opts: {
  video: VideoInfo;
  at: number; // segundo do vídeo original
  layout: Layout;
  webcam: Rect | null | undefined;
  workDir: string;
  assFile: string;
  outPath: string;
  fx?: Pick<Effects, "speakers" | "logo" | "game">;
}): Promise<void> {
  const fx = opts.fx ?? {};
  const filter = buildFilter(opts.video, opts.layout, opts.webcam, opts.assFile, "1080p60", fx);
  const args = [
    "-y",
    "-ss", Math.max(0, opts.at).toFixed(3), "-i", opts.video.path,
    ...(fx.logo ? ["-i", fx.logo.file] : []),
    "-filter_complex", filter, "-map", "[v]",
    "-frames:v", "1", "-q:v", "2",
    opts.outPath,
  ];
  await runWithProgress(args, 1, undefined, opts.workDir);
}

/** Silencia os palavrões e coloca um bip no lugar. */
export function beepFilter(beeps: Array<[number, number]>, len: number, input = "[0:a:0]"): string {
  const expr = beeps.map(([a, b]) => `between(t,${a.toFixed(2)},${b.toFixed(2)})`).join("+");
  return (
    `${input}volume=0:enable='${expr}'[am];` +
    `sine=frequency=1000:sample_rate=48000:duration=${len.toFixed(2)},volume=0.18,volume=0:enable='not(${expr})'[bp];` +
    `[am][bp]amix=inputs=2:duration=first:normalize=0[a]`
  );
}

/**
 * Roda o FFmpeg lendo a saída linha a linha, com progresso e tempo máximo.
 * Se passar do tempo, para e devolve o que já leu (resultado parcial ainda serve).
 */
export function streamFfmpeg(args: string[], total: number, onProgress: (p: number) => void, maxMs: number): Promise<string[]> {
  return new Promise((resolve) => {
    const lines: string[] = [];
    const cmd = Command.sidecar("binaries/ffmpeg", ["-hide_banner", "-nostats", "-progress", "pipe:2", ...args]);
    let child: Child | null = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(lines);
    };
    const timer = setTimeout(() => {
      child?.kill().catch(() => {});
      finish();
    }, maxMs);
    cmd.stdout.on("data", (l: string) => lines.push(l));
    cmd.stderr.on("data", (l: string) => {
      const m = /^out_time_us=(\d+)/.exec(l.trim());
      if (m && total > 0) onProgress(Math.min(1, Number(m[1]) / 1e6 / total));
    });
    cmd.on("close", finish);
    cmd.on("error", finish);
    cmd.spawn().then((c) => (child = c)).catch(finish);
  });
}

