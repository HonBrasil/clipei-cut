import { useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { fmtTime } from "../lib/format";
import { workDir } from "../lib/ffmpeg";
import { HUD, sheet, toBase64, type HudBox } from "../lib/gameplay";
import { exampleStrength, findSimilar, makeCells, soundPrint, type PlayExample } from "../lib/sound";
import type { GameCategory, VideoInfo } from "../lib/types";

type Result = { example: PlayExample; strength: number; found: number[] };

/**
 * "Ensinar uma jogada": a pessoa para o vídeo no momento exato de um abate e o app aprende
 * o som (para achar os parecidos) e a aparência (exemplo para a IA de visão).
 */
export function TeachPlay(props: {
  video: VideoInfo;
  cat: GameCategory;
  hud: HudBox | null;
  count: number; // exemplos já salvos nesse tipo de jogo
  onSave: (ex: PlayExample) => void;
  onClose: () => void;
}) {
  const { video, cat, hud, count, onSave, onClose } = props;
  const ref = useRef<HTMLVideoElement>(null);
  const src = useMemo(() => convertFileSrc(video.path), [video.path]);
  const [t, setT] = useState(0);
  const [busy, setBusy] = useState<{ label: string; pct: number } | null>(null);
  const [res, setRes] = useState<Result | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && !busy && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [busy, onClose]);

  const seek = (d: number) => {
    const v = ref.current;
    if (!v) return;
    v.pause();
    v.currentTime = Math.max(0, Math.min(video.duration, v.currentTime + d));
  };

  async function learn() {
    const at = ref.current?.currentTime ?? t;
    ref.current?.pause();
    setErr(null);
    setRes(null);
    try {
      setBusy({ label: "Ouvindo o vídeo…", pct: 0 });
      const print = await soundPrint(video, (pct) => setBusy({ label: "Ouvindo o vídeo…", pct }));
      setBusy({ label: "Guardando a imagem do abate…", pct: 1 });
      const dir = await workDir("ensinar");
      const p = await sheet(video, at, hud ?? HUD[cat], dir, Date.now() % 100000);
      const img = p ? await toBase64(p) : null;
      let cells = print ? makeCells(print, at) : null;
      const strength = print && cells ? exampleStrength(print, cells) : 0;
      if (strength < 0.5) cells = null; // som comum demais: só a imagem vale
      const found = print && cells ? findSimilar(print, cells).map((m) => m.t) : [];
      setRes({
        example: { id: `${Date.now()}`, cells, img, at: new Date().toISOString(), from: video.name },
        strength,
        found,
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="modalBack" role="dialog" aria-modal="true" aria-labelledby="teach-title" onClick={() => !busy && onClose()}>
      <div className="modal card teach" onClick={(e) => e.stopPropagation()}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <h2 id="teach-title" className="sub" style={{ fontSize: 18, flex: 1 }}>
            🎓 Ensinar uma jogada
          </h2>
          <button className="btn sm" onClick={onClose} disabled={!!busy} aria-label="Fechar">
            ✕
          </button>
        </div>
        <p className="small" style={{ color: "var(--soft)", margin: 0 }}>
          Ache no vídeo o <b>momento exato de um abate seu</b> — quando toca o som do abate ou o narrador fala — e clique em <b>“É aqui”</b>. O app aprende o
          som e a aparência e procura parecidos no vídeo todo. {count > 0 && <span className="muted">Você já tem {count} exemplo{count > 1 ? "s" : ""} desse tipo de jogo; os 3 mais recentes valem.</span>}
        </p>

        <video ref={ref} src={src} controls preload="metadata" className="teachVideo" onTimeUpdate={(e) => setT(e.currentTarget.currentTime)} />

        <div className="teachBar">
          <div style={{ display: "flex", gap: 6 }}>
            <button className="btn sm" onClick={() => seek(-1)} disabled={!!busy}>
              −1 s
            </button>
            <button className="btn sm" onClick={() => seek(-0.2)} disabled={!!busy}>
              −0,2
            </button>
            <button className="btn sm" onClick={() => seek(0.2)} disabled={!!busy}>
              +0,2
            </button>
            <button className="btn sm" onClick={() => seek(1)} disabled={!!busy}>
              +1 s
            </button>
          </div>
          <button className="btn primary" onClick={learn} disabled={!!busy}>
            {busy ? `${busy.label} ${Math.round(busy.pct * 100)}%` : `É aqui (${fmtTime(t)})`}
          </button>
        </div>

        {err && <div className="error">{err}</div>}

        {res && (
          <div className={`teachResult ${res.example.cells ? "ok" : "weak"}`} role="status">
            {res.example.cells ? (
              <>
                <b>
                  🔊 Som aprendido! Achei {res.found.length} momento{res.found.length === 1 ? "" : "s"} com o mesmo som neste vídeo.
                </b>
                {res.found.length > 0 && (
                  <div className="teachHits">
                    <span className="muted small">Clique para conferir:</span>
                    {res.found.slice(0, 16).map((x) => (
                      <button
                        key={x}
                        className="chip sm"
                        onClick={() => {
                          if (ref.current) {
                            ref.current.currentTime = Math.max(0, x - 1);
                            ref.current.play().catch(() => {});
                          }
                        }}
                      >
                        {fmtTime(x)}
                      </button>
                    ))}
                    {res.found.length > 16 && <span className="muted small">+{res.found.length - 16}</span>}
                  </div>
                )}
              </>
            ) : (
              <b>
                ⚠️ Esse momento não tem um som marcante (é parecido com o resto do vídeo). Guardei só a imagem do abate para a IA. Se o jogo tem som de abate ou
                narrador, tente parar exatamente quando ele toca.
              </b>
            )}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
              <button className="btn primary" onClick={() => onSave(res.example)}>
                Salvar exemplo e procurar jogadas
              </button>
              <button className="btn" onClick={() => setRes(null)}>
                Escolher outro momento
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
