// Regra do cupom (mesma conta no app: app/src/lib/coupons.ts). O servidor sempre recalcula.
import type { Product } from "./catalog.ts";

export type CouponRule = { code: string; kind: "valor" | "pct"; amount: number; applies: "tudo" | "planos" | "horas"; minPrice: number };

/** Preço mínimo cobrado (o meio de pagamento não aceita menos). */
export const MIN_PRICE = 1;

export function couponApplies(rule: CouponRule, product: Product): boolean {
  if (product.kind === "teste") return false;
  if (rule.applies === "planos" && product.kind !== "plano") return false;
  if (rule.applies === "horas" && product.kind !== "horas") return false;
  return product.price >= Number(rule.minPrice || 0);
}

/** Preço com o cupom (ou null se o cupom não vale para este produto). */
export function couponPrice(rule: CouponRule, product: Product): number | null {
  if (!couponApplies(rule, product)) return null;
  const off = rule.kind === "pct" ? (product.price * Math.min(90, rule.amount)) / 100 : rule.amount;
  return Math.max(MIN_PRICE, Math.round((product.price - off) * 100) / 100);
}
