// Envia os avisos de vencimento pelo Resend. Só o agendador do banco chama (senha interna no Vault).
// { "test_to": "email" } envia os três modelos para um endereço, com [TESTE] no assunto, sem mexer em clientes.
import { admin, env, json } from "../_shared/common.ts";
import { buildEmail, type Stage } from "../_shared/plan-emails.ts";

const FROM = Deno.env.get("RESEND_FROM") ?? "Clipei Cut <planos@avisos.clipeistudiodigital.com.br>";
const REPLY_TO = Deno.env.get("RESEND_REPLY_TO") ?? "clipeistudiodigital@gmail.com";
const SITE = "https://clipeistudiodigital.com.br/clipei-cut/";
const MAX = 80; // o plano grátis do Resend permite 100 e-mails por dia

async function send(to: string, mail: { subject: string; html: string; text: string }, key: string): Promise<string> {
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env("RESEND_API_KEY")}`, "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ from: FROM, to: [to], reply_to: REPLY_TO, ...mail }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.ok) return String(data.id ?? "");
  // Mesma chave com outro texto: uma tentativa anterior já tinha saído
  if (res.status === 409 && data.name === "invalid_idempotent_request") return "ja-enviado";
  throw new Error(`Resend ${res.status}: ${String(data.name ?? "")} ${String(data.message ?? "")}`.slice(0, 300));
}

const pause = () => new Promise((r) => setTimeout(r, 300));

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "metodo" }, 405);
  const db = admin();
  const { data: allowed } = await db.rpc("check_notices_key", { p_key: req.headers.get("x-notices-key") ?? "" });
  if (allowed !== true) return json({ error: "proibido" }, 403);
  const body = await req.json().catch(() => ({}));

  if (typeof body.test_to === "string" && body.test_to.includes("@")) {
    const stages: Array<[Stage, number]> = [["lembrete", 5], ["vespera", 1], ["vencido", -1]];
    const ids: string[] = [];
    for (const [stage, days] of stages) {
      const expiresAt = new Date(Date.now() + days * 86400_000).toISOString();
      const mail = buildEmail({ stage, days, expiresAt, product: "pro_mensal", name: null, renewUrl: SITE })!;
      ids.push(await send(body.test_to, { ...mail, subject: `[TESTE] ${mail.subject}` }, `teste-${crypto.randomUUID()}`));
      await pause();
    }
    return json({ test: ids });
  }

  const { data: settings } = await db.from("notice_settings").select("enabled").single();
  if (!settings?.enabled) return json({ enabled: false });

  const { data: due, error } = await db.rpc("plan_notices_due");
  if (error) {
    console.error("plan_notices_due", error);
    return json({ error: "banco" }, 500);
  }
  let sent = 0, failed = 0;
  for (const d of (due ?? []).slice(0, MAX)) {
    const { data: id, error: e1 } = await db.rpc("claim_plan_notice", { p_user: d.user_id, p_stage: d.stage, p_expires: d.plan_expires_at, p_product: d.product });
    if (e1 || !id) {
      if (e1) console.error("claim_plan_notice", e1);
      continue;
    }
    try {
      const renewUrl = `${env("SUPABASE_URL")}/functions/v1/renew?t=${id}`;
      const mail = buildEmail({ stage: d.stage, days: d.days, expiresAt: d.plan_expires_at, product: d.product, name: d.name, renewUrl });
      if (!mail) throw new Error(`produto sem texto: ${d.product}`);
      const resendId = await send(d.email, mail, id);
      const { error: e2 } = await db.from("plan_notices").update({ status: "sent", resend_id: resendId, sent_at: new Date().toISOString(), error: null }).eq("id", id);
      if (e2) console.error("aviso enviado, mas não registrado", id, e2);
      sent++;
    } catch (e) {
      failed++;
      const msg = String(e instanceof Error ? e.message : e);
      console.error("aviso de vencimento", id, msg);
      await db.from("plan_notices").update({ status: "error", error: msg.slice(0, 300) }).eq("id", id);
    }
    await pause();
  }
  console.log("avisos de vencimento", { sent, failed });
  return json({ sent, failed });
});
