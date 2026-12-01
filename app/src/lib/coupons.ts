// Cupons de promoção no app. A conta abaixo é a mesma do servidor
// (supabase/functions/_shared/coupon.ts), mas quem decide o preço final é sempre o servidor.
import { useCallback, useEffect, useState } from "react";
import { supabase } from "./supabase";

export type CouponRule = {
  code: string;
  kind: "valor" | "pct";
  amount: number;
  applies: "tudo" | "planos" | "horas";
  minPrice: number;
  expiresAt: string | null;
};
export type ProductKind = "plano" | "horas" | "teste";

export const MIN_PRICE = 1;

const ERR: Record<string, string> = {
  nao_encontrado: "Cupom não encontrado. Confira se digitou certinho.",
  expirado: "Esse cupom já venceu.",
  esgotado: "Esse cupom já foi usado o máximo de vezes.",
  ja_usado: "Você já usou esse cupom.",
  so_primeira_compra: "Esse cupom é só para a primeira compra.",
  login: "Entre na sua conta para usar um cupom.",
};

/** O servidor respondeu que o cupom não vale (diferente de erro de conexão). */
export class CouponInvalid extends Error {}

export const normalizeCode = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20);

export async function checkCoupon(code: string): Promise<CouponRule> {
  const { data, error } = await supabase.rpc("check_coupon", { p_code: normalizeCode(code) });
  if (error) throw new Error("Não consegui conferir o cupom agora. Tente de novo.");
  if (!data?.ok) throw new CouponInvalid(ERR[data?.reason] ?? "Cupom inválido.");
  return { ...data, amount: Number(data.amount), minPrice: Number(data.minPrice) } as CouponRule;
}

/** Preço com o cupom, ou null se ele não vale para esse produto. */
export function couponPrice(rule: CouponRule | null, kind: ProductKind, price: number): number | null {
  if (!rule || kind === "teste") return null;
  if (rule.applies === "planos" && kind !== "plano") return null;
  if (rule.applies === "horas" && kind !== "horas") return null;
  if (price < rule.minPrice) return null;
  const off = rule.kind === "pct" ? (price * Math.min(90, rule.amount)) / 100 : rule.amount;
  return Math.max(MIN_PRICE, Math.round((price - off) * 100) / 100);
}

export function couponLabel(r: CouponRule): string {
  const v = r.kind === "pct" ? `${r.amount}% OFF` : `${r.amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} OFF`;
  const onde = r.applies === "planos" ? " em planos" : r.applies === "horas" ? " em horas avulsas" : "";
  const min = r.minPrice > 0 ? ` · compras a partir de ${r.minPrice.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}` : "";
  return `${v}${onde}${min}`;
}

// O cupom aplicado fica guardado neste PC até a compra (vale para Planos e Meu grupo)
const KEY = "clipei.coupon";
const listeners = new Set<(r: CouponRule | null) => void>();
function readStored(): CouponRule | null {
  try {
    const r = JSON.parse(localStorage.getItem(KEY) ?? "null") as CouponRule | null;
    if (r?.expiresAt && new Date(r.expiresAt) < new Date()) return null;
    return r;
  } catch {
    return null;
  }
}
function store(r: CouponRule | null) {
  try {
    if (r) localStorage.setItem(KEY, JSON.stringify(r));
    else localStorage.removeItem(KEY);
  } catch {
    /* sem armazenamento: fica só nesta tela */
  }
  listeners.forEach((l) => l(r));
}
export const clearCoupon = () => store(null);

export function useCoupon() {
  const [coupon, setCoupon] = useState<CouponRule | null>(readStored);
  useEffect(() => {
    listeners.add(setCoupon);
    // confere de novo o cupom guardado (pode ter vencido, esgotado ou sido usado)
    const saved = readStored();
    if (saved) checkCoupon(saved.code).then(store).catch((e) => e instanceof CouponInvalid && store(null));
    return () => void listeners.delete(setCoupon);
  }, []);
  const apply = useCallback(async (code: string) => {
    const r = await checkCoupon(code);
    store(r);
    return r;
  }, []);
  return { coupon, apply, clear: clearCoupon };
}
