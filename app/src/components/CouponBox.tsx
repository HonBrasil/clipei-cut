import { useState } from "react";
import { Icon } from "./Icon";
import { couponLabel, normalizeCode, type CouponRule } from "../lib/coupons";
import { brl } from "../lib/account";

/** Campo "Tem um cupom?" com aplicar/remover. */
export function CouponBox(props: { coupon: CouponRule | null; onApply: (code: string) => Promise<unknown>; onClear: () => void }) {
  const { coupon, onApply, onClear } = props;
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (normalizeCode(code).length < 3) {
      setErr("Digite o código do cupom.");
      return;
    }
    setBusy(true);
    setErr(null);
    try {
      await onApply(code);
      setCode("");
      setOpen(false);
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
    } finally {
      setBusy(false);
    }
  }

  if (coupon) {
    return (
      <div className="couponOn" role="status">
        <span className="couponTag">
          <Icon name="check" size={14} width={3} /> {coupon.code}
        </span>
        <span className="small">
          <b>{couponLabel(coupon)}</b> — os preços abaixo já estão com o desconto.
          {coupon.expiresAt && <span className="muted"> Vale até {new Date(coupon.expiresAt).toLocaleDateString("pt-BR")}.</span>}
        </span>
        <button className="linkBtn" onClick={onClear}>
          Remover
        </button>
      </div>
    );
  }
  if (!open) {
    return (
      <button className="couponAsk" onClick={() => setOpen(true)}>
        🎟️ Tem um cupom de desconto? <b>Aplicar cupom</b>
      </button>
    );
  }
  return (
    <form className="couponForm" onSubmit={submit}>
      <label htmlFor="cupom" className="sr-only">
        Código do cupom
      </label>
      <input
        id="cupom"
        className="input"
        autoFocus
        placeholder="Ex.: BLACKFRIDAY"
        value={code}
        maxLength={24}
        onChange={(e) => setCode(e.target.value.toUpperCase())}
        aria-invalid={!!err}
        aria-describedby={err ? "cupomErr" : undefined}
        style={{ textTransform: "uppercase", letterSpacing: 1, fontWeight: 700 }}
      />
      <button className="btn primary" disabled={busy}>
        {busy ? "Conferindo…" : "Aplicar"}
      </button>
      <button type="button" className="btn" onClick={() => (setOpen(false), setErr(null))}>
        Cancelar
      </button>
      {err && (
        <span id="cupomErr" className="small" style={{ color: "var(--red-text)", flexBasis: "100%" }}>
          {err}
        </span>
      )}
    </form>
  );
}

/** Preço com o valor antigo riscado quando há desconto. */
export function Price(props: { price: number; final: number | null; size?: number; suffix?: string }) {
  const { price, final, size, suffix } = props;
  const has = final !== null && final < price;
  return (
    <div className="priceRow">
      {has && <s className="oldPrice">{brl(price)}</s>}
      <span className="price" style={size ? { fontSize: size } : undefined}>
        {brl(has ? final! : price)}
      </span>
      {suffix && <span className="muted small"> {suffix}</span>}
      {has && <span className="badge ok offBadge">−{brl(price - final!)}</span>}
    </div>
  );
}
