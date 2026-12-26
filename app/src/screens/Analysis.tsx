import { useEffect, useRef, useState, type PointerEvent as RPointerEvent } from "react";
import { Icon } from "../components/Icon";
import { extractAudioChunks, extractFrames } from "../lib/ffmpeg";
import { detectWebcam } from "../lib/detect";
import { ApiError, clipsFromEvents, findClips, transcribe } from "../lib/ai";
import { audioEnergy, detectPlays, HUD, isGame, type HudBox } from "../lib/gameplay";
import { reactionMoments } from "../lib/reaction";
import { judgeClips } from "../lib/judge";
import type { PlayExample } from "../lib/sound";
import { TeachPlay } from "../components/TeachPlay";
import { fmtTime } from "../lib/format";
import type { GameEvent, GameStats, Layout, Project, Rect } from "../lib/types";
import { useSettings } from "../lib/settings";
import { GAME_ASPECT, gameArea } from "../lib/area";
import { openSupport } from "../lib/support";

type StepId = "detect" | "audio" | "transcribe" | "gameplay" | "ai";
type StepState = { status: "wait" | "doing" | "done"; pct?: number };

const STEP_LABEL: Record<StepId, string> = {
  detect: "Detectando a webcam",
  audio: "Separando o áudio",
  transcribe: "Transcrevendo o que foi falado",
  gameplay: "Procurando jogadas na tela",
  ai: "IA escolhendo os melhores momentos",
};

export function Analysis(props: {
  project: Project;
  online: boolean;
  paid: boolean;
  onChange: (fn: (p: Project) => Project) => void;
  onCredits: (n: number) => void;
  onBack: () => void;
  onDone: () => void;
}) {
  const { project, online, paid, onChange, onCredits, onBack, onDone } = props;
  const { settings, update } = useSettings();
  const { video } = project;
  const [steps, setSteps] = useState<Record<StepId, StepState>>({
    detect: { status: "wait" },
    audio: { status: "wait" },
    transcribe: { status: "wait" },
    gameplay: { status: "wait" },
    ai: { status: "wait" },
  });
  const [error, setError] = useState<string | null>(null);
  const [runId, setRunId] = useState(0);
  const [confidence, setConfidence] = useState(0);
  const started = useRef(-1);
  const alreadyDone = Boolean(project.clips);

  const set = (id: StepId, s: StepState) => setSteps((prev) => ({ ...prev, [id]: s }));

  useEffect(() => {
    if (alreadyDone || started.current === runId) return;
    started.current = runId;
    let cancelled = false;

    (async () => {
      try {
        setError(null);
        if (!online && !(project.transcript && project.clips)) {
          throw new Error("Sem internet. A transcrição e a IA precisam de conexão. Conecte-se e clique em “Tentar de novo”.");
        }
        // 1) Webcam (local, rápido) — já mostra a prévia enquanto o resto roda
        if (project.frameUrl) {
          set("detect", { status: "done" });
        } else {
          set("detect", { status: "doing" });
          const frames = await extractFrames(video);
          const det = await detectWebcam(video, frames);
          if (cancelled) return;
          setConfidence(det.confidence);
          onChange((p) => ({
            ...p,
            frameUrl: det.frameUrl,
            webcam: det.webcam,
            speakers: det.speakers,
            layout: det.speakers && (det.faceCam || !det.webcam) ? "podcast" : det.webcam ? "cam-top" : "game-only",
          }));
          set("detect", { status: "done" });
        }

        // 2 e 3) Áudio + transcrição — pulados se o projeto já tem a transcrição salva (não gasta créditos de novo)
        let transcript = project.transcript;
        if (transcript) {
          set("audio", { status: "done" });
          set("transcribe", { status: "done" });
        } else {
          set("audio", { status: "doing", pct: 0 });
          const chunks = await extractAudioChunks(video, (pct) => set("audio", { status: "doing", pct }));
          set("audio", { status: "done" });

          set("transcribe", { status: "doing", pct: 0 });
          transcript = await transcribe(chunks, settings.language, (pct) => set("transcribe", { status: "doing", pct }), onCredits);
          const saved = transcript;
          // guarda mesmo se a tela foi fechada: a transcrição já descontou as horas
          onChange((p) => ({ ...p, transcript: saved }));
          if (cancelled) return;
          set("transcribe", { status: "done" });
        }
        // 4) Jogadas na tela (modo jogo): picos de áudio + mudanças de imagem no PC, e a IA olha só esses momentos
        let events = project.gameEvents;
        let energy: number[] | null = null;
        if (isGame(project.prefs.category) && !events) {
          set("gameplay", { status: "doing", pct: 0 });
          const r = await detectPlays(video, project.prefs.category!, (pct) => set("gameplay", { status: "doing", pct }), {
            nick: project.prefs.nick ?? "",
            hud: hudRef.current,
            examples: examplesRef.current,
            transcript,
            paid,
          }).catch((e) => {
            console.warn("jogadas", e);
            return { events: [] as GameEvent[], stats: { cands: 0, analyzed: 0, failed: 0, error: String(e) } as GameStats };
          });
          if (cancelled) return;
          events = r.events;
          energy = "energy" in r ? r.energy ?? null : null;
          onChange((p) => ({ ...p, gameEvents: r.events, gameStats: r.stats }));
        }
        set("gameplay", { status: "done" });
        if (transcript.words.length < 20 && !(events ?? []).some((e) => e.score >= 60)) {
          throw new Error("Quase não há fala nesse vídeo, então a IA não consegue escolher momentos.");
        }

        // 5) IA escolhe os clipes (com os picos de reação do criador como pista)
        set("ai", { status: "doing", pct: 0 });
        if (!energy) energy = await audioEnergy(video).catch(() => null);
        const reactions = reactionMoments(transcript, energy);
        onChange((p) => ({ ...p, reactions }));
        const perHour = { poucos: 4, equilibrado: 8, muitos: 14 }[settings.clipsAmount];
        const clips = await findClips(transcript, project.prefs, (pct) => set("ai", { status: "doing", pct }), perHour, {
          paid,
          events: events ?? [],
          reactions,
          energy,
          judge: (pool, prog) => judgeClips(video, transcript, pool, project.prefs.category ?? "conversa", prog),
        });
        if (cancelled) return;
        set("ai", { status: "done" });
        onChange((p) => ({ ...p, clips }));
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError && e.code === "sem_creditos") setError("Seus créditos de IA acabaram. Escolha um plano para continuar.");
        else if (e instanceof TypeError || /failed to fetch|network/i.test(String(e)))
          setError("A conexão com a internet caiu durante a análise. O que já foi feito está salvo: conecte-se e clique em “Tentar de novo”.");
        else setError(e instanceof Error ? e.message : String(e));
        setSteps((prev) => {
          const next = { ...prev };
          (Object.keys(next) as StepId[]).forEach((k) => next[k].status === "doing" && (next[k] = { status: "wait" }));
          return next;
        });
      }
    })();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runId]);

  const ready = Boolean(project.clips);
  const layout = project.layout ?? "cam-top";
  // Onde aparecem os avisos de abate (por tipo de jogo; o app lembra para os próximos vídeos)
  const cat = project.prefs.category;
  const gameMode = isGame(cat) && layout !== "podcast";
  const hudSaved = cat ? settings.hudAreas?.[cat] ?? null : null;
  const hudBox = cat ? hudSaved ?? HUD[cat] : null;
  const hudRef = useRef<HudBox | null>(hudSaved);
  hudRef.current = hudSaved;
  const examples = cat ? settings.playExamples?.[cat] ?? [] : [];
  const examplesRef = useRef<PlayExample[]>(examples);
  examplesRef.current = examples;
  const [teach, setTeach] = useState(false);
  const [redo, setRedo] = useState<{ busy: boolean; pct: number; msg: string | null }>({ busy: false, pct: 0, msg: null });

  async function redoPlays(withExamples?: PlayExample[]) {
    if (!cat || !project.transcript) return;
    setRedo({ busy: true, pct: 0, msg: null });
    try {
      const r = await detectPlays(video, cat, (pct) => setRedo((x) => ({ ...x, pct })), {
        nick: project.prefs.nick ?? "",
        hud: hudRef.current,
        examples: withExamples ?? examplesRef.current,
        transcript: project.transcript,
        paid,
      });
      const current = project.clips ?? [];
      const rankFrom = current.reduce((m, c) => Math.max(m, (c.rank ?? -1) + 1), current.length);
      const novos = clipsFromEvents(r.events, project.prefs, project.transcript, current, 55, project.reactions ?? [], "energy" in r ? r.energy ?? null : null).map((c, i) => ({ ...c, rank: rankFrom + i }));
      onChange((p) => ({ ...p, gameEvents: r.events, gameStats: r.stats, clips: [...(p.clips ?? []), ...novos] }));
      setRedo({
        busy: false,
        pct: 1,
        msg: r.stats.analyzed === 0 && r.stats.error
          ? `Não deu para analisar: ${r.stats.error}`
          : `${r.events.length} jogada${r.events.length === 1 ? "" : "s"} vista${r.events.length === 1 ? "" : "s"} · ${novos.length} clipe${novos.length === 1 ? "" : "s"} novo${novos.length === 1 ? "" : "s"}`,
      });
    } catch (e) {
      setRedo({ busy: false, pct: 0, msg: e instanceof Error ? e.message : String(e) });
    }
  }
  const gameAspect = layout === "cam-top" || layout === "game-only" ? GAME_ASPECT[layout] : undefined;

  return (
    <>
      <header style={{ display: "flex", flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between", gap: 16 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <button className="linkBtn" style={{ alignSelf: "flex-start", display: "flex", gap: 6, alignItems: "center" }} onClick={onBack}>
            <Icon name="back" size={14} /> Voltar
          </button>
          <h1 className="title">
            <span className="sl">//</span> Analisando seu <em>vídeo</em>
          </h1>
          <span className="muted small">
            {video.name} · {fmtTime(video.duration)} · {video.width}×{video.height} · {Math.round(video.fps)} fps
          </span>
        </div>
      </header>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 24, alignItems: "flex-start" }}>
        <section style={{ flex: "3 1 520px", minWidth: 0, display: "flex", flexDirection: "column", gap: 12 }} aria-label="Pré-visualização">
          {project.frameUrl ? (
            <CamEditor
              frameUrl={project.frameUrl}
              video={{ w: video.width, h: video.height }}
              boxes={
                layout === "podcast" && project.speakers
                  ? project.speakers.map((rect, i) => ({ id: `p${i}`, rect, label: i === 0 ? "Pessoa 1 · em cima" : "Pessoa 2 · embaixo", aspect: 1080 / 960, kind: i === 1 ? "alt" : "" }))
                  : [
                      ...(gameAspect
                        ? [{ id: "game", rect: gameArea(project.game, gameAspect, video.width, video.height), label: "🎮 Jogo", aspect: gameAspect, kind: "game" }]
                        : []),
                      ...(layout === "cam-top" && project.webcam
                        ? [{ id: "webcam", rect: project.webcam, label: `📷 Webcam${confidence > 0 ? ` · ${Math.round(confidence * 100)}%` : ""}`, kind: "" }]
                        : []),
                      ...(gameMode && hudBox
                        ? [
                            {
                              id: "hud",
                              rect: { x: hudBox.x * video.width, y: hudBox.y * video.height, w: hudBox.s * video.width, h: hudBox.s * video.height },
                              label: "🔔 Avisos de abate",
                              aspect: video.width / video.height,
                              kind: "hud",
                            },
                          ]
                        : []),
                    ]
              }
              onRect={(id, r) =>
                onChange((p) =>
                  id === "p0" && p.speakers
                    ? { ...p, speakers: [r, p.speakers[1]] as [Rect, Rect] }
                    : id === "p1" && p.speakers
                      ? { ...p, speakers: [p.speakers[0], r] as [Rect, Rect] }
                      : id === "game"
                        ? { ...p, game: r }
                        : id === "hud"
                          ? p
                          : { ...p, webcam: r },
                )
              }
              onRectSide={(id, r) => {
                if (id !== "hud" || !cat) return;
                const box = { x: r.x / video.width, y: r.y / video.height, s: Math.max(0.12, Math.min(1, r.w / video.width)) };
                update({ hudAreas: { ...(settings.hudAreas ?? {}), [cat]: box } });
              }}
            />
          ) : (
            <div className="frame" style={{ aspectRatio: `${video.width} / ${video.height}`, display: "flex", alignItems: "center", justifyContent: "center" }}>
              <span className="muted">Carregando prévia…</span>
            </div>
          )}
          <div className="areaRow">
            <div style={{ flex: "1 1 260px", display: "flex", flexDirection: "column", gap: 10, minWidth: 0 }}>
              <span className="muted small">
                {layout === "podcast"
                  ? "Arraste cada quadro para a pessoa certa. A pessoa 1 fica em cima e a 2 embaixo no vídeo final."
                  : layout === "wide"
                    ? "No horizontal o vídeo inteiro aparece, sem recorte."
                    : layout === "cam-top"
                      ? project.webcam
                        ? "Arraste o quadro verde para escolher a parte do jogo e o vermelho para a webcam. Use o canto branco para aproximar ou afastar."
                        : "Arraste o quadro verde para escolher a parte do jogo. Não achamos webcam: clique em “Marcar webcam” se tiver uma câmera."
                      : "Arraste o quadro verde para escolher a parte da tela que aparece no vídeo. Use o canto branco para aproximar ou afastar."}
              </span>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {gameAspect && project.game && (
                  <button className="btn" onClick={() => onChange((p) => ({ ...p, game: null }))}>
                    Centralizar jogo
                  </button>
                )}
                {layout === "cam-top" && !project.webcam && project.frameUrl && (
            <button
              className="btn"
              style={{ alignSelf: "flex-start" }}
              onClick={() =>
                onChange((p) => ({
                  ...p,
                  webcam: { x: Math.round(video.width * 0.7), y: Math.round(video.height * 0.05), w: Math.round(video.width * 0.26), h: Math.round(video.width * 0.26 * 0.75) },
                }))
              }
            >
              Marcar webcam
            </button>
          )}
                {layout === "cam-top" && project.webcam && (
                  <button className="btn" onClick={() => onChange((p) => ({ ...p, webcam: null, layout: "game-only" }))}>
                    Sem webcam
                  </button>
                )}
              </div>
            </div>
            {project.frameUrl && gameAspect && (
              <OutputPreview frameUrl={project.frameUrl} W={video.width} H={video.height} layout={layout} webcam={project.webcam ?? null} game={project.game ?? null} />
            )}
          </div>
          {teach && cat && (
            <TeachPlay
              video={video}
              cat={cat}
              hud={hudSaved}
              count={examples.length}
              onClose={() => setTeach(false)}
              onSave={(ex) => {
                const next = [...examples, ex].slice(-3);
                update({ playExamples: { ...(settings.playExamples ?? {}), [cat]: next } });
                setTeach(false);
                if (alreadyDone) redoPlays(next);
              }}
            />
          )}
          {gameMode && cat && (
            <div className="hudHelp">
              <span className="small">
                <b>🔔 Avisos de abate:</b> arraste o quadro amarelo para onde o jogo mostra as mortes (kill feed, mensagens de abate). A IA dá zoom nessa área. O app lembra a posição para os próximos vídeos desse tipo.
                {hudSaved && (
                  <>
                    {" "}
                    <button className="linkBtn small" onClick={() => update({ hudAreas: { ...(settings.hudAreas ?? {}), [cat]: undefined } })}>
                      Voltar ao padrão
                    </button>
                  </>
                )}
              </span>
              <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                <button className="btn" disabled={redo.busy} onClick={() => setTeach(true)}>
                  🎓 Ensinar uma jogada
                </button>
                <span className="small muted">
                  {examples.length
                    ? `${examples.length} exemplo${examples.length > 1 ? "s" : ""} ensinado${examples.length > 1 ? "s" : ""} (${examples.filter((e) => e.cells).length} com som)`
                    : "Marque 1 abate seu e o app procura o mesmo som e o mesmo aviso no vídeo todo."}
                </span>
                {examples.length > 0 && (
                  <button className="linkBtn small" onClick={() => update({ playExamples: { ...(settings.playExamples ?? {}), [cat]: [] } })}>
                    Apagar exemplos
                  </button>
                )}
              </div>
              {project.gameStats && (
                <span className="small muted" role="status">
                  Última busca: {project.gameStats.analyzed} de {project.gameStats.cands} momentos analisados pela IA
                  {project.gameStats.announcer !== undefined && ` · ${project.gameStats.announcer} falas do narrador`}
                  {project.gameStats.sound !== undefined && examples.some((e) => e.cells) && ` · ${project.gameStats.sound} sons iguais ao exemplo`}
                  {!!project.gameStats.second && ` · ${project.gameStats.second} revistos pela segunda opinião`} · {project.gameEvents?.length ?? 0} jogada
                  {(project.gameEvents?.length ?? 0) === 1 ? "" : "s"}
                  {project.gameStats.failed > 0 && (
                    <span style={{ color: "var(--red-text)" }}>
                      {" "}
                      · {project.gameStats.failed} falharam{project.gameStats.error ? ` (${project.gameStats.error})` : ""}
                    </span>
                  )}
                </span>
              )}
              {alreadyDone && project.transcript && (
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                  <button className="btn" disabled={redo.busy || !online} onClick={() => redoPlays()}>
                    {redo.busy ? `Procurando jogadas… ${Math.round(redo.pct * 100)}%` : "🔎 Procurar jogadas de novo"}
                  </button>
                  {redo.msg && <span className="small">{redo.msg}</span>}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="card" style={{ flex: "2 1 360px", minWidth: 0, display: "flex", flexDirection: "column", gap: 18 }} aria-label="Progresso e formato">
          <ol className="steps">
            {(Object.keys(STEP_LABEL) as StepId[]).map((id) => {
              const s = ready ? { status: "done" as const } : steps[id];
              return (
                <li key={id} className={`step ${s.status}`}>
                  <span className="dot">{s.status === "done" && <Icon name="check" size={12} color="#0a0a0d" width={3.4} />}</span>
                  {STEP_LABEL[id]}
                  {s.status === "doing" && s.pct != null && <span className="pct">{Math.round(s.pct * 100)}%</span>}
                </li>
              );
            })}
          </ol>

          {error && (
            <div className="error">
              {error}
              <div style={{ marginTop: 10 }}>
                <button className="btn" onClick={() => setRunId((n) => n + 1)}>
                  Tentar de novo
                </button>{" "}
                <button className="btn" onClick={() => openSupport(`Erro na análise: ${error}`)}>
                  Pedir ajuda
                </button>
              </div>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <h2 className="sub" style={{ fontSize: 16 }}>
              Formato do clipe
            </h2>
            <div className="layouts">
              <LayoutBtn id="cam-top" cur={layout} name="Cam em cima" desc="Webcam no topo e jogo embaixo" onPick={(l) => onChange((p) => ({ ...p, layout: l }))} />
              <LayoutBtn id="game-only" cur={layout} name="Recorte central" desc="Vertical, sem separar a câmera" onPick={(l) => onChange((p) => ({ ...p, layout: l }))} />
              <LayoutBtn
                id="podcast"
                cur={layout}
                name="Podcast"
                desc="2 pessoas, tela dividida"
                onPick={(l) => onChange((p) => ({ ...p, layout: l, speakers: p.speakers ?? defaultSpeakers(video.width, video.height) }))}
              />
              <LayoutBtn id="wide" cur={layout} name="Horizontal" desc="16:9 para YouTube" onPick={(l) => onChange((p) => ({ ...p, layout: l }))} />
            </div>
          </div>

          <button className="btn primary big" disabled={!ready} onClick={onDone}>
            {ready ? `Ver ${project.clips!.length} clipes` : "Aguarde a análise…"} <Icon name="arrow" />
          </button>
          <span className="muted small" style={{ textAlign: "center" }}>
            Usa {fmtTime(video.duration)} dos seus créditos · para a IA vão o áudio e imagens de alguns momentos
          </span>
        </section>
      </div>
    </>
  );
}

function LayoutBtn(props: { id: Layout; cur: Layout; name: string; desc: string; onPick: (l: Layout) => void }) {
  const on = props.id === props.cur;
  const mini =
    props.id === "wide" ? (
      <div style={{ width: 96, height: 54, borderRadius: 6, background: "#26303c" }} />
    ) : (
      <div style={{ width: 46, height: 82, borderRadius: 6, overflow: "hidden", background: "#26303c", display: "flex", flexDirection: "column" }}>
        {props.id === "cam-top" && <div style={{ height: "38%", background: "#5b4a78" }} />}
        {props.id === "podcast" && (
          <>
            <div style={{ height: "50%", background: "#5b4a78", borderBottom: "2px solid #0b0b0f" }} />
            <div style={{ height: "50%", background: "#3d5a78" }} />
          </>
        )}
      </div>
    );
  return (
    <button className={`layout ${on ? "on" : ""}`} aria-pressed={on} onClick={() => props.onPick(props.id)}>
      <div className="mini">{mini}</div>
      <b>{props.name}</b>
      <span>{props.desc}</span>
    </button>
  );
}

type EditBox = { id: string; rect: Rect; label: string; aspect?: number; kind?: string };

/** Imagem do vídeo com os quadros (webcam, jogo, pessoas) arrastáveis/redimensionáveis. */
function CamEditor(props: {
  frameUrl: string;
  video: { w: number; h: number };
  boxes: EditBox[];
  onRect: (id: string, r: Rect) => void;
  onRectSide?: (id: string, r: Rect) => void; // quadros que não fazem parte do projeto (ex.: avisos de abate)
}) {
  const { frameUrl, video, boxes } = props;
  const onRect = (id: string, r: Rect) => (id === "hud" ? props.onRectSide?.(id, r) : props.onRect(id, r));
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<{ b: EditBox; mode: "move" | "resize"; sx: number; sy: number } | null>(null);

  function begin(e: RPointerEvent, b: EditBox, mode: "move" | "resize") {
    e.stopPropagation();
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { b, mode, sx: e.clientX, sy: e.clientY };
  }
  function move(e: RPointerEvent) {
    const d = drag.current;
    const el = box.current;
    if (!d || !el) return;
    const k = video.w / el.clientWidth;
    const dx = (e.clientX - d.sx) * k;
    const dy = (e.clientY - d.sy) * k;
    const start = d.b.rect;
    const aspect = d.b.aspect;
    let r: Rect;
    if (d.mode === "move") {
      r = { ...start, x: clamp(start.x + dx, 0, video.w - start.w), y: clamp(start.y + dy, 0, video.h - start.h) };
    } else if (aspect) {
      // proporção travada: o canto segue o mouse pelo lado que mexeu mais
      const minW = Math.max(80, video.h * 0.2 * aspect);
      let w = clamp(Math.max(start.w + dx, (start.h + dy) * aspect), minW, video.w - start.x);
      let h = w / aspect;
      if (start.y + h > video.h) {
        h = video.h - start.y;
        w = h * aspect;
      }
      r = { ...start, w, h };
    } else {
      r = { ...start, w: clamp(start.w + dx, 80, video.w - start.x), h: clamp(start.h + dy, 60, video.h - start.y) };
    }
    onRect(d.b.id, { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.w), h: Math.round(r.h) });
  }
  function end() {
    drag.current = null;
  }
  // teclado: setas movem o quadro selecionado (acessibilidade)
  function key(e: React.KeyboardEvent, b: EditBox) {
    const step = (e.shiftKey ? 0.05 : 0.01) * video.w;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (!d) return;
    e.preventDefault();
    const r = b.rect;
    onRect(b.id, { ...r, x: Math.round(clamp(r.x + d[0], 0, video.w - r.w)), y: Math.round(clamp(r.y + d[1], 0, video.h - r.h)) });
  }

  return (
    <div ref={box} className="frame" onPointerMove={move} onPointerUp={end} onPointerCancel={end}>
      <img src={frameUrl} alt="Quadro do vídeo" />
      {boxes.map((b) => {
        const { rect, label } = b;
        // o rótulo vai para dentro/baixo quando o quadro encosta no topo
        const tagInside = rect.y / video.h < 0.08;
        return (
          <div
            key={b.id}
            className={`camBox ${b.kind ?? ""}`}
            tabIndex={0}
            role="group"
            aria-label={`${label}: arraste para mover`}
            onKeyDown={(e) => key(e, b)}
            onPointerDown={(e) => begin(e, b, "move")}
            style={{
              left: `${(rect.x / video.w) * 100}%`,
              top: `${(rect.y / video.h) * 100}%`,
              width: `${(rect.w / video.w) * 100}%`,
              height: `${(rect.h / video.h) * 100}%`,
            }}
          >
            <span className="tag" style={tagInside ? { top: 8, left: 8 } : undefined}>
              {label}
            </span>
            <span className="handle" onPointerDown={(e) => begin(e, b, "resize")} />
          </div>
        );
      })}
    </div>
  );
}

/** Miniatura de como o clipe vai ficar (com o quadro de referência). */
function OutputPreview(props: { frameUrl: string; W: number; H: number; layout: Layout; webcam: Rect | null; game: Rect | null }) {
  const { frameUrl, W, H, layout, webcam, game } = props;
  const ref = useRef<HTMLCanvasElement>(null);
  const [img, setImg] = useState<HTMLImageElement | null>(null);
  useEffect(() => {
    const i = new Image();
    i.onload = () => setImg(i);
    i.src = frameUrl;
  }, [frameUrl]);
  useEffect(() => {
    const c = ref.current;
    if (!c || !img) return;
    const ctx = c.getContext("2d")!;
    const CW = c.width;
    const CH = c.height;
    const sx = img.naturalWidth / W; // o quadro pode estar em resolução menor que o vídeo
    const sy = img.naturalHeight / H;
    const draw = (r: Rect, dx: number, dy: number, dw: number, dh: number) => ctx.drawImage(img, r.x * sx, r.y * sy, r.w * sx, r.h * sy, dx, dy, dw, dh);
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, CW, CH);
    if (layout === "cam-top" && webcam) {
      const camH = (CH * 720) / 1920;
      const ca = 1080 / 720;
      let cw = Math.min(webcam.w, W);
      let ch = Math.min(webcam.h, H);
      if (cw / ch > ca) cw = ch * ca;
      else ch = cw / ca;
      draw({ x: webcam.x + (Math.min(webcam.w, W) - cw) / 2, y: webcam.y + (Math.min(webcam.h, H) - ch) / 2, w: cw, h: ch }, 0, 0, CW, camH);
      draw(gameArea(game, 1080 / 1200, W, H), 0, camH, CW, CH - camH);
    } else {
      draw(gameArea(game, 9 / 16, W, H), 0, 0, CW, CH);
    }
  }, [img, W, H, layout, webcam, game]);
  return (
    <figure className="outPrev">
      <canvas ref={ref} width={216} height={384} aria-label="Prévia de como o clipe vai ficar" />
      <figcaption>Como vai ficar</figcaption>
    </figure>
  );
}

function clamp(n: number, a: number, b: number) {
  return Math.min(Math.max(n, a), Math.max(a, b));
}

/** Áreas iniciais do podcast: metade esquerda e metade direita, na proporção 9:8. */
function defaultSpeakers(W: number, H: number): [Rect, Rect] {
  const w = Math.min(W / 2, H * 1.125);
  const h = w / 1.125;
  const y = Math.max(0, (H - h) / 2);
  return [
    { x: Math.round(W / 4 - w / 2 < 0 ? 0 : W / 4 - w / 2), y: Math.round(y), w: Math.round(w), h: Math.round(h) },
    { x: Math.round(Math.min(W - w, (3 * W) / 4 - w / 2)), y: Math.round(y), w: Math.round(w), h: Math.round(h) },
  ];
}
