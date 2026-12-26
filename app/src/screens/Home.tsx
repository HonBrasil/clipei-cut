import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Icon } from "../components/Icon";
import { probe } from "../lib/ffmpeg";
import { fmtHours, fmtTime } from "../lib/format";
import type { Prefs, Project } from "../lib/types";
import { newProjectId } from "../lib/projects";
import { useSettings } from "../lib/settings";
import { GAME_CATS, isGame, usesNick } from "../lib/gameplay";

const VIDEO_EXT = ["mp4", "mkv", "mov", "flv", "webm", "avi", "ts", "m4v"];
const DURATIONS: Array<{ label: string; prefs: Prefs }> = [
  { label: "15–30 s", prefs: { minSec: 15, maxSec: 30 } },
  { label: "30–60 s", prefs: { minSec: 30, maxSec: 60 } },
  { label: "60–90 s", prefs: { minSec: 60, maxSec: 90 } },
];

export function Home({
  credits,
  online,
  paid,
  trialBlocked,
  onStart,
  onPlans,
}: {
  credits: number | null;
  online: boolean;
  paid: boolean;
  trialBlocked?: boolean;
  onStart: (p: Project) => void;
  onPlans: () => void;
}) {
  const [dur, setDur] = useState(1);
  const { settings, update } = useSettings();
  const [count, setCount] = useState<number | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needHours, setNeedHours] = useState(false);

  async function load(path: string) {
    const ext = path.split(".").pop()?.toLowerCase() ?? "";
    if (!VIDEO_EXT.includes(ext)) {
      setError("Esse arquivo não parece um vídeo. Use MP4, MKV, MOV, FLV ou WEBM.");
      return;
    }
    if (!online) {
      setError("Sem internet. Conecte-se para analisar um vídeo novo. Seus projetos já analisados continuam em Meus clipes.");
      return;
    }
    setBusy(true);
    setError(null);
    setNeedHours(false);
    try {
      const video = await probe(path);
      if (!video.hasAudio) throw new Error("Esse vídeo não tem áudio, e a IA precisa ouvir o que foi falado para achar os melhores momentos.");
      if (video.duration < 30) throw new Error("O vídeo é curto demais (menos de 30 segundos).");
      if (credits != null && credits < video.duration) {
        setNeedHours(true);
        throw new Error(
          `Esse vídeo tem ${fmtTime(video.duration)} e você tem ${fmtHours(credits)} de créditos. Escolha um vídeo menor ou adicione créditos.`,
        );
      }
      onStart({ id: newProjectId(), createdAt: new Date().toISOString(), video, prefs: { ...DURATIONS[dur].prefs, count: paid ? count : null, category: settings.category ?? "outros", nick: usesNick(settings.category) && settings.gameNick ? settings.gameNick : undefined, focus: isGame(settings.category) ? settings.focus ?? "equilibrado" : "falas" }, layout: "cam-top" });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  // Arrastar e soltar arquivos na janela
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    getCurrentWebview()
      .onDragDropEvent((ev) => {
        if (ev.payload.type === "over" || ev.payload.type === "enter") setOver(true);
        else if (ev.payload.type === "leave") setOver(false);
        else if (ev.payload.type === "drop") {
          setOver(false);
          const p = ev.payload.paths[0];
          if (p) load(p);
        }
      })
      .then((u) => (unlisten = u));
    return () => unlisten?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dur, credits, online, count, paid]);

  async function pick() {
    const selected = await open({ multiple: false, filters: [{ name: "Vídeos", extensions: VIDEO_EXT }] });
    if (typeof selected === "string") load(selected);
  }

  return (
    <>
      <header style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="eyebrow">Bem-vindo ao Clipei Cut</span>
          <h1 className="title">
            <span className="sl">//</span> Novo <em>projeto</em>
          </h1>
        </div>
        <div className="note" style={{ borderRadius: 99 }}>
          <Icon name="shield" size={16} color="#4ade80" /> O arquivo do vídeo fica no seu PC
        </div>
      </header>

      {trialBlocked && (
        <div className="toolbar" style={{ borderColor: "#6b5418", background: "#2a2210" }}>
          <span className="small" style={{ color: "#ffe2a3", lineHeight: 1.5 }}>
            <b style={{ color: "#fff1cc" }}>A hora de teste grátis já foi usada neste computador.</b> Para analisar vídeos, escolha um plano ou compre horas avulsas.
          </span>
          <button className="btn primary" onClick={onPlans}>
            Ver planos
          </button>
        </div>
      )}

      <button data-tour="drop" className={`drop ${over ? "over" : ""}`} onClick={pick} disabled={busy}>
        <div className="icon">
          <Icon name="upload" size={28} color="#ff3b4a" />
        </div>
        <span style={{ fontFamily: "Space Grotesk, sans-serif", fontSize: 20, fontWeight: 600 }}>
          {busy ? "Lendo o vídeo…" : "Arraste o vídeo aqui ou clique para escolher"}
        </span>
        <span className="muted" style={{ fontSize: 14, maxWidth: 420, lineHeight: 1.5 }}>
          Gravações do OBS, lives ou podcasts. MP4, MKV, MOV, FLV ou WEBM.
        </span>
      </button>

      {error && (
        <div className="error">
          {error}
          {needHours && (
            <div style={{ marginTop: 10 }}>
              <button className="btn primary" onClick={onPlans}>
                Ver planos e horas avulsas
              </button>
            </div>
          )}
        </div>
      )}

      <section className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-labelledby="cat">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <h2 id="cat" className="sub" style={{ fontSize: 16 }}>
            Tipo de vídeo
          </h2>
          <span className="badge ai">novo · detecta jogadas na tela</span>
        </div>
        <div className="catGrid" role="radiogroup" aria-labelledby="cat">
          {GAME_CATS.map((c) => (
            <button key={c.id} role="radio" aria-checked={settings.category === c.id} className={`catOpt ${settings.category === c.id ? "on" : ""}`} onClick={() => update({ category: c.id })} title={c.hint}>
              <span className="catIcon" aria-hidden>
                {c.icon}
              </span>
              <b>{c.label}</b>
              <span>{c.hint}</span>
            </button>
          ))}
        </div>
        <span className="muted small">
          {settings.category === "conversa"
            ? "A IA escolhe os momentos pelo que foi falado, com apoio de algumas imagens do vídeo."
            : "Além da fala, a IA procura jogadas na imagem do jogo (abates, gols, vitórias…) — mesmo quando você está calado."}
        </span>
        {isGame(settings.category) && (
          <div className="focusRow">
            <span>Foco dos clipes</span>
            <div className="seg" role="radiogroup" aria-label="Foco dos clipes">
              {(
                [
                  ["falas", "🎙️ Falas"],
                  ["equilibrado", "⚖️ Equilibrado"],
                  ["jogadas", "🎮 Jogadas"],
                ] as const
              ).map(([id, label]) => (
                <button key={id} role="radio" aria-checked={(settings.focus ?? "equilibrado") === id} className={(settings.focus ?? "equilibrado") === id ? "on" : ""} onClick={() => update({ focus: id })}>
                  {label}
                </button>
              ))}
            </div>
            <span className="muted small">
              {(settings.focus ?? "equilibrado") === "falas"
                ? "Mais momentos de conversa, zoeira e histórias; poucas jogadas."
                : (settings.focus ?? "equilibrado") === "jogadas"
                  ? "Mais lances do jogo; as melhores falas continuam entrando."
                  : "Metade falas, metade jogadas. Jogada com reação sua vem primeiro."}
            </span>
          </div>
        )}
        {usesNick(settings.category) && (
          <label className="nickRow">
            <span>
              Seu nick no jogo <span className="muted">(opcional)</span>
            </span>
            <input
              className="input"
              value={settings.gameNick ?? ""}
              maxLength={32}
              placeholder="Ex.: Gabriel_TTV"
              onChange={(e) => update({ gameNick: e.target.value })}
              aria-describedby="nickHelp"
            />
            <span id="nickHelp" className="muted small">
              Com o nick, a IA reconhece os <b>seus</b> abates no kill feed e ignora os dos outros jogadores.
            </span>
          </label>
        )}
      </section>

      <section data-tour="duracao" className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-labelledby="dur">
        <h2 id="dur" className="sub" style={{ fontSize: 16 }}>
          Duração dos clipes
        </h2>
        <div className="chips">
          {DURATIONS.map((d, i) => (
            <button key={d.label} className={`chip ${dur === i ? "on" : ""}`} aria-pressed={dur === i} onClick={() => setDur(i)}>
              {d.label}
            </button>
          ))}
        </div>
        <span className="muted small">A legenda em português é gerada automaticamente. Para a IA vão o áudio e imagens de alguns momentos, nunca o arquivo do vídeo.</span>
      </section>

      <section data-tour="quantidade" className="card" style={{ display: "flex", flexDirection: "column", gap: 12 }} aria-labelledby="qtd">
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <h2 id="qtd" className="sub" style={{ fontSize: 16 }}>
            Quantos clipes gerar
          </h2>
          {!paid && <span className="planTag">Planos pagos</span>}
        </div>
        <div className="chips">
          {([null, 5, 10, 15, 20] as Array<number | null>).map((n) => {
            const on = paid ? count === n : n === null;
            return (
              <button
                key={String(n)}
                className={`chip ${on ? "on" : ""}`}
                aria-pressed={on}
                disabled={!paid && n !== null}
                title={!paid && n !== null ? "Disponível nos planos pagos" : undefined}
                onClick={() => setCount(n)}
              >
                {n === null ? (paid ? "Automático" : "Até 3 (Grátis)") : `${n} clipes`}
              </button>
            );
          })}
        </div>
        {paid ? (
          <span className="muted small">No automático, a IA escolhe só os momentos mais fortes. Com uma quantidade, ela completa até chegar no número pedido.</span>
        ) : (
          <span className="muted small">
            No Grátis a IA entrega até 3 clipes por vídeo.{" "}
            <button className="linkBtn" onClick={onPlans}>
              Ver planos
            </button>
          </span>
        )}
      </section>

      <section className="card" aria-labelledby="net" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <h2 id="net" className="sub" style={{ fontSize: 16 }}>
          O que precisa de internet
        </h2>
        <div className="netinfo">
          <span>
            <Icon name="wifi" size={15} color="#b9a3ff" /> Precisa: entrar na conta, transcrever e a IA escolher os clipes
          </span>
          <span>
            <Icon name="check" size={15} color="#4ade80" /> Funciona offline: detectar a webcam, assistir e exportar clipes já analisados
          </span>
        </div>
      </section>
    </>
  );
}
