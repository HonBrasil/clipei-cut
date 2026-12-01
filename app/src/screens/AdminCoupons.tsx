import { useCallback, useEffect, useState } from "react";
import { brl, PLAN_INFO } from "../lib/account";
import { couponLabel, couponPrice, normalizeCode, type CouponRule } from "../lib/coupons";
import { adminCall } from "./AdminUsers";

type CouponRow = {
  code: string;
  kind: "valor" | "pct";
  amount: number;
  applies: "tudo" | "planos" | "horas";
  min_price: number;
  max_uses: number | null;
  once_per_user: boolean;
  first_purchase_only: boolean;
  expires_at: string | null;
  active: boolean;
  note: string | null;
  created_at: string;
  uses: number;
  discount_total: number;
  revenue: number;
};

type Draft = {
  isNew: boolean;
  code: string;
  kind: "valor" | "pct";
  amount: string;
  applies: "tudo" | "planos" | "horas";
  minPrice: string;
  maxUses: string;
  expiresAt: string; // yyyy-mm-dd
  oncePerUser: boolean;
  firstPurchaseOnly: boolean;
  note: string;
  active: boolean;
};

const EMPTY: Draft = { isNew: true, code: "", kind: "valor", amount: "10", applies: "tudo", minPrice: "", maxUses: "100", expiresAt: "", oncePerUser: true, firstPurchaseOnly: false, note: "", active: true };

function randomCode() {
  const A = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  return "CLIPEI" + Array.from({ length: 4 }, () => A[Math.floor(Math.random() * A.length)]).join("");
}
const toRule = (d: { code: string; kind: "valor" | "pct"; amount: number; applies: CouponRule["applies"]; minPrice: number }): CouponRule => ({ ...d, expiresAt: null });

function status(c: CouponRow): { text: string; cls: string } {
  if (!c.active) return { text: "Pausado", cls: "" };
  if (c.expires_at && new Date(c.expires_at) < new Date()) return { text: "Vencido", cls: "" };
  if (c.max_uses !== null && c.uses >= c.max_uses) return { text: "Esgotado", cls: "" };
  return { text: "Ativo", cls: "ok" };
}

export function AdminCoupons() {
  const [list, setList] = useState<CouponRow[] | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [delAsk, setDelAsk] = useState<string | null>(null); // confirmação em 2 cliques

  const load = useCallback(async () => {
    try {
      const r = await adminCall<{ coupons: CouponRow[] }>({ action: "coupons" });
      setList(r.coupons);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function run(body: Record<string, unknown>, done: string) {
    setBusy(true);
    setError(null);
    setOk(null);
    try {
      const r = await adminCall<{ coupons: CouponRow[] }>(body);
      setList(r.coupons);
      setOk(done);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!draft) return;
    const d = draft;
    const saved = await run(
      {
        action: "coupon_save",
        isNew: d.isNew,
        coupon: {
          code: normalizeCode(d.code),
          kind: d.kind,
          amount: Number(d.amount.replace(",", ".")),
          applies: d.applies,
          minPrice: Number(d.minPrice.replace(",", ".")) || 0,
          maxUses: d.maxUses.trim() ? Number(d.maxUses) : null,
          // vale até o fim do dia escolhido (horário de Brasília)
          expiresAt: d.expiresAt ? `${d.expiresAt}T23:59:59-03:00` : null,
          oncePerUser: d.oncePerUser,
          firstPurchaseOnly: d.firstPurchaseOnly,
          note: d.note,
          active: d.active,
        },
      },
      d.isNew ? `Cupom ${normalizeCode(d.code)} criado.` : "Cupom atualizado.",
    );
    if (saved) setDraft(null);
  }

  function edit(c: CouponRow) {
    setDraft({
      isNew: false,
      code: c.code,
      kind: c.kind,
      amount: String(c.amount),
      applies: c.applies,
      minPrice: c.min_price > 0 ? String(c.min_price) : "",
      maxUses: c.max_uses ? String(c.max_uses) : "",
      expiresAt: c.expires_at ? new Date(c.expires_at).toLocaleDateString("sv-SE", { timeZone: "America/Sao_Paulo" }) : "",
      oncePerUser: c.once_per_user,
      firstPurchaseOnly: c.first_purchase_only,
      note: c.note ?? "",
      active: c.active,
    });
  }

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setOk(`Código ${code} copiado.`);
    } catch {
      setOk(`Código: ${code}`);
    }
  }

  // Exemplo de preço para o admin ver o efeito antes de salvar
  const amount = Number(draft?.amount.replace(",", ".") ?? 0);
  const rule = draft && amount > 0 ? toRule({ code: draft.code, kind: draft.kind, amount, applies: draft.applies, minPrice: Number(draft.minPrice.replace(",", ".")) || 0 }) : null;
  const examples: Array<[string, "plano" | "horas", number]> = [
    ["Criador mensal", "plano", PLAN_INFO.criador.monthly],
    ["Pro mensal", "plano", PLAN_INFO.pro.monthly],
    ["Pro anual", "plano", PLAN_INFO.pro.yearly],
    ["+5 horas", "horas", 24.9],
  ];

  return (
    <section style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div className="toolbar">
        <span className="small" style={{ color: "var(--soft)" }}>
          Crie códigos de desconto para promoções e lives. O cliente aplica em <b>Planos</b> antes de pagar; o uso só conta quando o pagamento é aprovado.
        </span>
        {!draft && (
          <button className="btn primary" onClick={() => setDraft({ ...EMPTY, code: randomCode() })}>
            + Novo cupom
          </button>
        )}
      </div>

      {error && <div className="error">{error}</div>}
      {ok && <div className="okMsg">{ok}</div>}

      {draft && (
        <div className="adminBox couponEditor">
          <h3>{draft.isNew ? "Novo cupom" : `Editar ${draft.code}`}</h3>
          <div className="cGrid">
            <label className="field">
              <span>Código</span>
              <div style={{ display: "flex", gap: 6 }}>
                <input
                  className="input"
                  value={draft.code}
                  disabled={!draft.isNew}
                  maxLength={20}
                  onChange={(e) => setDraft({ ...draft, code: normalizeCode(e.target.value) })}
                  style={{ fontWeight: 800, letterSpacing: 1 }}
                />
                {draft.isNew && (
                  <button type="button" className="btn" onClick={() => setDraft({ ...draft, code: randomCode() })} title="Gerar código aleatório">
                    🎲
                  </button>
                )}
              </div>
            </label>
            <label className="field">
              <span>Desconto</span>
              <div style={{ display: "flex", gap: 6 }}>
                <div className="seg segRow" role="radiogroup" aria-label="Tipo de desconto">
                  <button type="button" role="radio" aria-checked={draft.kind === "valor"} className={draft.kind === "valor" ? "on" : ""} onClick={() => setDraft({ ...draft, kind: "valor" })}>
                    R$
                  </button>
                  <button type="button" role="radio" aria-checked={draft.kind === "pct"} className={draft.kind === "pct" ? "on" : ""} onClick={() => setDraft({ ...draft, kind: "pct" })}>
                    %
                  </button>
                </div>
                <input className="input" inputMode="decimal" value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: e.target.value.replace(/[^0-9.,]/g, "") })} aria-label="Valor do desconto" style={{ flex: "1 1 0", minWidth: 0 }} />
              </div>
            </label>
            <label className="field">
              <span>Vale para</span>
              <select className="input" value={draft.applies} onChange={(e) => setDraft({ ...draft, applies: e.target.value as Draft["applies"] })}>
                <option value="tudo">Planos e horas avulsas</option>
                <option value="planos">Só planos (inclui grupos)</option>
                <option value="horas">Só horas avulsas</option>
              </select>
            </label>
            <label className="field">
              <span>Limite de usos</span>
              <input className="input" inputMode="numeric" placeholder="Sem limite" value={draft.maxUses} onChange={(e) => setDraft({ ...draft, maxUses: e.target.value.replace(/\D/g, "") })} />
            </label>
            <label className="field">
              <span>Vale até</span>
              <input className="input" type="date" value={draft.expiresAt} onChange={(e) => setDraft({ ...draft, expiresAt: e.target.value })} />
            </label>
            <label className="field">
              <span>Compra mínima (R$)</span>
              <input className="input" inputMode="decimal" placeholder="Qualquer valor" value={draft.minPrice} onChange={(e) => setDraft({ ...draft, minPrice: e.target.value.replace(/[^0-9.,]/g, "") })} />
            </label>
          </div>
          <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
            <label className="chk">
              <input type="checkbox" checked={draft.oncePerUser} onChange={(e) => setDraft({ ...draft, oncePerUser: e.target.checked })} /> Uma vez por pessoa
            </label>
            <label className="chk">
              <input type="checkbox" checked={draft.firstPurchaseOnly} onChange={(e) => setDraft({ ...draft, firstPurchaseOnly: e.target.checked })} /> Só na primeira compra
            </label>
            <label className="chk">
              <input type="checkbox" checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} /> Ativo
            </label>
          </div>
          <label className="field cNote">
            <span>Observação (só você vê)</span>
            <input className="input" maxLength={200} placeholder="Ex.: live de sexta, parceria com fulano" value={draft.note} onChange={(e) => setDraft({ ...draft, note: e.target.value })} />
          </label>

          {rule && (
            <div className="cPreview" aria-label="Exemplo de preços com o cupom">
              <b className="small">{couponLabel(rule)}</b>
              <div className="cPrevList">
                {examples.map(([name, kind, price]) => {
                  const f = couponPrice(rule, kind, price);
                  return (
                    <span key={name} className="small">
                      {name}: {f === null ? <span className="muted">não vale</span> : <><s className="muted">{brl(price)}</s> → <b>{brl(f)}</b></>}
                    </span>
                  );
                })}
              </div>
              <span className="muted" style={{ fontSize: 12 }}>O menor valor cobrado é R$ 1,00. Não soma com o desconto de seguidor de criador: vale o que for maior.</span>
            </div>
          )}

          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn primary" disabled={busy || normalizeCode(draft.code).length < 3 || !(amount > 0)} onClick={save}>
              {busy ? "Salvando…" : draft.isNew ? "Criar cupom" : "Salvar"}
            </button>
            <button className="btn" onClick={() => setDraft(null)}>
              Cancelar
            </button>
          </div>
        </div>
      )}

      {list === null ? (
        <span className="muted small">Carregando cupons…</span>
      ) : list.length === 0 ? (
        <div className="empty">
          <b>Nenhum cupom ainda</b>
          <span className="muted small">Crie o primeiro em “+ Novo cupom”.</span>
        </div>
      ) : (
        <div className="adminTable" role="table" aria-label="Cupons">
          <div className="couponRow head" role="row">
            <span>Código</span>
            <span>Desconto</span>
            <span>Usos</span>
            <span>Validade</span>
            <span>Vendido</span>
            <span>Status</span>
            <span />
          </div>
          {list.map((c) => {
            const st = status(c);
            return (
              <div key={c.code} className={`couponRow ${st.cls ? "" : "off"}`} role="row">
                <span>
                  <button className="couponCode" onClick={() => copy(c.code)} title="Copiar código">
                    {c.code}
                  </button>
                  {c.note && <span className="muted" style={{ fontSize: 12, display: "block" }}>{c.note}</span>}
                </span>
                <span className="small" data-l="Desconto">{couponLabel(toRule({ code: c.code, kind: c.kind, amount: Number(c.amount), applies: c.applies, minPrice: Number(c.min_price) }))}</span>
                <span data-l="Usos">
                  <b>{c.uses}</b>
                  <span className="muted">{c.max_uses ? ` / ${c.max_uses}` : ""}</span>
                </span>
                <span className="small" data-l="Validade">{c.expires_at ? new Date(c.expires_at).toLocaleDateString("pt-BR") : "Sem data"}</span>
                <span className="small" data-l="Vendido" title={`Desconto dado: ${brl(Number(c.discount_total))}`}>
                  {brl(Number(c.revenue))}
                </span>
                <span>
                  <span className={`badge ${st.cls}`}>{st.text}</span>
                </span>
                <span style={{ display: "flex", gap: 4, justifyContent: "flex-end" }}>
                  <button className="btn sm" disabled={busy} onClick={() => edit(c)}>
                    Editar
                  </button>
                  <button className="btn sm" disabled={busy} onClick={() => run({ action: "coupon_active", code: c.code, active: !c.active }, c.active ? "Cupom pausado." : "Cupom ativado.")}>
                    {c.active ? "Pausar" : "Ativar"}
                  </button>
                  <button
                    className="btn sm"
                    disabled={busy}
                    style={delAsk === c.code ? { borderColor: "var(--red-text)", color: "var(--red-text)" } : undefined}
                    onClick={() => {
                      if (delAsk !== c.code) return setDelAsk(c.code);
                      setDelAsk(null);
                      run({ action: "coupon_delete", code: c.code }, c.uses > 0 ? "Cupom já usado: foi desativado (o histórico fica)." : "Cupom apagado.");
                    }}
                    onBlur={() => setDelAsk((x) => (x === c.code ? null : x))}
                    title={c.uses > 0 ? "Já foi usado: será desativado e o histórico fica" : "Apagar de vez"}
                  >
                    {delAsk === c.code ? "Confirmar?" : "Apagar"}
                  </button>
                </span>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
