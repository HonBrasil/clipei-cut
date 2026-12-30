// Botão "Renovar" dos avisos por e-mail: abre o pagamento do mesmo plano, sem precisar do app.
// O código do link só permite pagar por aquela conta; não mostra nenhum dado dela.
import { admin, env } from "../_shared/common.ts";
import { CATALOG } from "../_shared/catalog.ts";
import { createLink } from "../_shared/infinitepay.ts";

const BACK_URL = Deno.env.get("CHECKOUT_BACK_URL") ?? "https://clipeistudiodigital.com.br/clipei-cut/";
const say = (msg: string, status = 200) => new Response(msg, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
const go = (url: string) => new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });

Deno.serve(async (req) => {
  if (req.method === "HEAD") return new Response(null);
  if (req.method !== "GET") return say("Use o botão do e-mail.", 405);
  const token = new URL(req.url).searchParams.get("t") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(token)) return say("Link inválido. Abra o Clipei Cut e renove em Planos.", 400);

  const db = admin();
  const { data: n } = await db.from("plan_notices").select("id, user_id, product, plan_expires_at, order_nsu").eq("id", token).maybeSingle();
  const product = n ? CATALOG[n.product] : undefined;
  if (!n || !product) return say("Link não encontrado. Abra o Clipei Cut e renove em Planos.", 404);

  // Já renovou (ou mudou de plano) depois deste aviso: não deixa pagar de novo sem querer
  const { data: p } = await db.from("profiles").select("plan_expires_at").eq("id", n.user_id).single();
  if (!p?.plan_expires_at || new Date(p.plan_expires_at).getTime() !== new Date(n.plan_expires_at).getTime()) {
    return say("Seu plano já foi renovado ou alterado depois deste aviso. Confira a validade no Clipei Cut, em Planos.");
  }
  if (Date.now() - new Date(n.plan_expires_at).getTime() > 30 * 86400_000) return say("Este link venceu. Abra o Clipei Cut e renove em Planos.", 410);

  // Clicou de novo: usa o mesmo pagamento (o link da InfinitePay vale 3 dias)
  if (n.order_nsu) {
    const { data: o } = await db.from("checkout_orders").select("status, checkout_url, created_at").eq("order_nsu", n.order_nsu).maybeSingle();
    if (o?.status === "paid") return say("Pagamento já recebido. Abra o Clipei Cut para usar o seu plano.");
    if (o?.status === "pending" && o.checkout_url && Date.now() - new Date(o.created_at).getTime() < 2 * 86400_000) return go(o.checkout_url);
  }

  const orderNsu = `cc-${crypto.randomUUID()}`;
  const cents = Math.round(product.price * 100);
  const { error } = await db.from("checkout_orders").insert({ order_nsu: orderNsu, user_id: n.user_id, product: product.id, amount_cents: cents });
  if (error) {
    console.error("renovar: pedido", error);
    return say("Não consegui abrir o pagamento agora. Tente de novo em instantes.", 500);
  }
  try {
    const { data: u } = await db.auth.admin.getUserById(n.user_id);
    const url = await createLink({
      orderNsu,
      description: product.title,
      priceCents: cents,
      webhookUrl: `${env("SUPABASE_URL")}/functions/v1/ip-webhook`,
      redirectUrl: `${BACK_URL}?pagamento=ok`,
      customer: { email: u.user?.email, name: (u.user?.user_metadata?.name as string) ?? undefined },
    });
    await db.from("checkout_orders").update({ checkout_url: url }).eq("order_nsu", orderNsu);
    await db.from("plan_notices").update({ order_nsu: orderNsu }).eq("id", n.id);
    return go(url);
  } catch (e) {
    console.error("renovar", e);
    return say("Não consegui abrir o pagamento agora. Tente de novo em instantes ou renove no Clipei Cut, em Planos.", 502);
  }
});
