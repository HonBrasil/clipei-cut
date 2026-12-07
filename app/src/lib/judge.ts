// Juiz final: manda todos os candidatos do vídeo de uma vez para a IA comparar,
// descartar os fracos e reescrever título/gancho. Se falhar, o app segue com o que já tinha.
import { join } from "@tauri-apps/api/path";
import { authHeaders, fnUrl, parse } from "./ai";
import { run, workDir } from "./ffmpeg";
import { toBase64 } from "./gameplay";
import type { Clip, GameCategory, Transcript, VideoInfo } from "./types";

const MAX_IMGS = 40;

/** Uma imagem pequena do momento principal do clipe (jogada ou meio da fala). */
async function thumb(video: VideoInfo, c: Clip, dir: string, i: number): Promise<string | null> {
  const at = Math.min(Math.max(0, video.duration - 0.5), c.start + (c.end - c.start) * (c.kind === "fala" ? 0.5 : 0.6));
  const file = `juiz_${i}.jpg`;
  const r = await run(
    "ffmpeg",
    ["-y", "-hide_banner", "-loglevel", "error", "-ss", at.toFixed(2), "-i", video.path, "-frames:v", "1",
      "-vf", "scale=640:360:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2", "-q:v", "8", file],
    dir,
  );
  if (r.code !== 0) return null;
  try {
    return await toBase64(await join(dir, file));
  } catch {
    return null;
  }
}

function spoken(t: Transcript, c: Clip): string {
  return t.words
    .filter((w) => w.start >= c.start && w.end <= c.end + 0.2)
    .map((w) => w.word)
    .join(" ")
    .slice(0, 900);
}

/**
 * Devolve os clipes com nota final, título e gancho do juiz (os fracos saem),
 * ou null se o juiz não respondeu (aí o app usa a lista original).
 */
export async function judgeClips(video: VideoInfo, t: Transcript, pool: Clip[], cat: GameCategory, onProgress?: (p: number) => void): Promise<Clip[] | null> {
  if (pool.length < 2) return null;
  const dir = await workDir("juiz");
  // imagens só para os candidatos mais promissores (as outras vão só com o texto)
  const withImg = new Set([...pool].sort((a, b) => b.score - a.score).slice(0, MAX_IMGS).map((c) => c.id + c.start));
  const imgs: Array<string | null> = new Array(pool.length).fill(null);
  let done = 0;
  const queue = pool.map((c, i) => ({ c, i })).filter(({ c }) => withImg.has(c.id + c.start));
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      imgs[job.i] = await thumb(video, job.c, dir, job.i).catch(() => null);
      onProgress?.(0.6 * (++done / Math.max(1, withImg.size)));
    }
  };
  await Promise.all([worker(), worker(), worker()]);

  try {
    const res = await fetch(fnUrl("judge"), {
      method: "POST",
      headers: { ...(await authHeaders()), "Content-Type": "application/json" },
      body: JSON.stringify({
        category: cat,
        candidates: pool.map((c, i) => ({
          dur: c.end - c.start,
          kind: c.kind ?? "fala",
          text: spoken(t, c),
          game: c.game ? c.game.label || c.game.type : "",
          reaction: c.reaction ?? "",
          score: c.score,
          img: imgs[i] ?? undefined,
        })),
      }),
    });
    const data = (await parse(res)) as { results: Array<{ i: number; keep: boolean; score: number; title: string; hook: string }> };
    onProgress?.(1);
    if (!data.results?.length) return null;
    const byI = new Map(data.results.map((r) => [r.i, r]));
    const judged = pool.map((c, i) => {
      const r = byI.get(i);
      if (!r) return { c, keep: true };
      return {
        c: { ...c, score: r.score, title: r.title || c.title, hook: r.hook || c.hook },
        keep: r.keep,
      };
    });
    const kept = judged.filter((x) => x.keep).map((x) => x.c);
    // nunca deixa a lista quase vazia: se o juiz cortou demais, volta os melhores descartados
    const minKeep = Math.min(pool.length, 3);
    if (kept.length < minKeep) {
      const extra = judged.filter((x) => !x.keep).map((x) => x.c).sort((a, b) => b.score - a.score);
      kept.push(...extra.slice(0, minKeep - kept.length));
    }
    return kept;
  } catch (e) {
    console.warn("juiz final", e);
    return null;
  }
}
