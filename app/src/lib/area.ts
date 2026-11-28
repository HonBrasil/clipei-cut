// Área do jogo escolhida pelo usuário (em pixels do vídeo original).
// Guardamos um retângulo só; cada formato usa a proporção dele, mantendo o mesmo centro e a mesma altura (zoom).
import type { Layout, Rect } from "./types";

/** Proporção (largura/altura) da parte do jogo em cada formato. */
export const GAME_ASPECT: Partial<Record<Layout, number>> = {
  "cam-top": 1080 / 1200,
  "game-only": 9 / 16,
  square: 1,
};

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);
const evenPos = (n: number) => Math.max(0, Math.floor(n / 2) * 2);

export function gameArea(game: Rect | null | undefined, aspect: number, W: number, H: number): Rect {
  let h = game ? game.h : H;
  let w = h * aspect;
  if (w > W) {
    w = W;
    h = w / aspect;
  }
  if (h > H) {
    h = H;
    w = h * aspect;
  }
  const cx = game ? game.x + game.w / 2 : W / 2;
  const cy = game ? game.y + game.h / 2 : H / 2;
  const x = Math.max(0, Math.min(W - w, cx - w / 2));
  const y = Math.max(0, Math.min(H - h, cy - h / 2));
  const r = { x: evenPos(x), y: evenPos(y), w: even(w), h: even(h) };
  // arredondar não pode passar da borda
  r.w = Math.min(r.w, W - r.x - ((W - r.x) % 2));
  r.h = Math.min(r.h, H - r.y - ((H - r.y) % 2));
  return r;
}
