// Textos dos avisos de vencimento. Sem acesso à rede ou ao banco: só monta o e-mail.
import { CATALOG } from "./catalog.ts";

export type Stage = "lembrete" | "vespera" | "vencido";
export type Notice = { stage: Stage; product: string; expiresAt: string; days: number; name?: string | null; renewUrl: string };

const TZ = "America/Sao_Paulo";
const PLAN = { criador: "Criador", pro: "Pro", studio: "Studio" } as Record<string, string>;
const HOURS = { criador: 15, pro: 50, studio: 150 } as Record<string, number>;
const GROUP = { duo: { name: "Duo", people: 2 }, trio: { name: "Trio", people: 3 }, squad: { name: "Squad", people: 4 } } as Record<string, { name: string; people: number }>;
const WHATS = "+55 62 99868-9137";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const brl = (n: number) => `R$ ${n.toFixed(2).replace(".", ",").replace(/\B(?=(\d{3})+,)/g, ".")}`;

export function describe(productId: string) {
  const parts = productId.split("_");
  const group = GROUP[parts[1]] ?? null;
  const product = CATALOG[productId];
  if (!product || product.kind !== "plano" || !PLAN[parts[0]]) return null;
  return {
    name: `${PLAN[parts[0]]}${group ? ` ${group.name}` : ""}`,
    hours: HOURS[parts[0]],
    people: group?.people ?? 1,
    price: brl(product.price),
    period: product.period === "anual" ? "12 meses" : "1 mês",
  };
}

export function buildEmail(n: Notice): { subject: string; html: string; text: string } | null {
  const p = describe(n.product);
  if (!p) return null;
  const at = new Date(n.expiresAt);
  const date = at.toLocaleDateString("pt-BR", { timeZone: TZ, day: "numeric", month: "long" });
  const weekday = at.toLocaleDateString("pt-BR", { timeZone: TZ, weekday: "long" });
  const time = at.toLocaleTimeString("pt-BR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).replace(":", "h");
  const when = n.days <= 0 ? "hoje" : n.days === 1 ? "amanhã" : `em ${n.days} dias`;
  const hello = n.name?.trim() ? `Olá, ${n.name.trim().slice(0, 60)}!` : "Olá!";
  const hours = p.people > 1 ? `as ${p.hours} horas por mês de cada pessoa do grupo` : `as suas ${p.hours} horas por mês`;
  const group = p.people > 1 ? [`O plano é do grupo: ao renovar, você libera o acesso das ${p.people} pessoas.`] : [];
  const where = p.people > 1 ? "Meu grupo" : "Planos";

  let subject: string, title: string, body: string[];
  if (n.stage === "lembrete") {
    subject = `Seu plano ${p.name} vence ${when}`;
    title = `Seu plano ${p.name} vence ${when}`;
    body = [
      `O seu plano do Clipei Cut vale até ${weekday}, ${date}, às ${time}.`,
      `Nada é cobrado automaticamente. Para continuar com ${hours} e sem marca d'água, é só renovar.`,
      "Pode renovar agora: o tempo novo soma ao que você ainda tem, e você não perde nenhum dia.",
      ...group,
    ];
  } else if (n.stage === "vespera") {
    subject = `Seu plano ${p.name} vence ${when}`;
    title = `Seu plano ${p.name} vence ${when}, às ${time}`;
    body = [
      "Se você não renovar, a conta volta para o plano Grátis: as horas do plano acabam e os vídeos passam a sair com marca d'água e em 720p.",
      "Seus projetos continuam no seu computador, e as horas avulsas não vencem.",
      ...group,
    ];
  } else {
    subject = `Seu plano ${p.name} venceu`;
    title = `Seu plano ${p.name} venceu`;
    body = [
      `Ele valia até ${date}, e a conta voltou para o plano Grátis. Seus projetos continuam no seu computador, e as horas avulsas não vencem.`,
      `Para voltar a usar ${hours}, é só renovar. O plano é liberado assim que o pagamento é aprovado.`,
      ...group,
      "Este é o último aviso sobre este vencimento.",
    ];
  }
  const button = `Renovar ${p.period} por ${p.price}`;
  const how = `Pix ou cartão, pela InfinitePay. Se preferir, renove no aplicativo, em ${where}.`;
  const foot = `Dúvidas? Responda este e-mail ou chame no WhatsApp ${WHATS}.`;
  const why = "Você recebeu este aviso porque tem ou teve um plano pago do Clipei Cut. Clipei Studio Digital.";

  const text = [hello, "", title + ".", "", ...body.flatMap((l) => [l, ""]), `${button}: ${n.renewUrl}`, "", how, "", foot, "", why].join("\n");
  const td = (style: string, inner: string) => `<tr><td style="${style}">${inner}</td></tr>`;
  const html = `<!doctype html>
<html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;background:#0a0a0d;font-family:Arial,Helvetica,sans-serif;color:#f4f4f6">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0d;padding:32px 12px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#131318;border:1px solid #23232c;border-radius:16px;padding:32px;text-align:left">
${td("font-size:22px;font-weight:bold;color:#ffffff", `Clipei <span style="background:#e3121f;color:#fff;padding:2px 8px;border-radius:6px">Cut</span>`)}
${td("padding-top:24px;font-size:20px;line-height:1.35;font-weight:bold;color:#ffffff", esc(title))}
${td("padding-top:14px;font-size:15px;line-height:1.6;color:#c8c8d0", esc(hello))}
${body.map((l) => td("padding-top:10px;font-size:15px;line-height:1.6;color:#c8c8d0", esc(l))).join("\n")}
${td("padding-top:24px", `<a href="${esc(n.renewUrl)}" style="display:inline-block;background:#e3121f;color:#ffffff;text-decoration:none;font-size:16px;font-weight:bold;padding:14px 24px;border-radius:10px">${esc(button)}</a>`)}
${td("padding-top:14px;font-size:13px;line-height:1.6;color:#9a9aa6", esc(how))}
${td("padding-top:24px;font-size:13px;line-height:1.6;color:#9a9aa6", esc(foot))}
${td("padding-top:12px;font-size:12px;line-height:1.5;color:#7d7d89", esc(why))}
</table></td></tr></table></body></html>`;
  return { subject, html, text };
}
