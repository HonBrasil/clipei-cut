// Gestão de contas pelo painel admin: buscar, ver perfil, dar/tirar horas e mudar assinatura.
// Só responde para o e-mail de administrador (confirmado no login do Supabase).
import { admin, corsHeaders, fail, json, requireUser } from "../_shared/common.ts";
import { mp } from "../_shared/mp.ts";

const ADMINS = (Deno.env.get("ADMIN_EMAILS") ?? "g4master01@gmail.com").split(",").map((e) => e.trim().toLowerCase());
const PLANS = ["free", "criador", "pro", "studio"];
const MAX_HOURS = 1000;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return fail("metodo", "Use POST.", 405);

  const me = await requireUser(req);
  const adminEmail = me?.email?.toLowerCase() ?? "";
  if (!me || !ADMINS.includes(adminEmail) || !me.email_confirmed_at) return fail("proibido", "Acesso restrito.", 403);

  const body = await req.json().catch(() => ({}));
  const action = String(body.action ?? "");
  const userId = typeof body.userId === "string" ? body.userId : "";
  const note = typeof body.note === "string" ? body.note.slice(0, 300).trim() : "";
  const db = admin();

  const needUser = () => /^[0-9a-f-]{36}$/i.test(userId);

  try {
    if (action === "list") {
      const q = String(body.query ?? "").replace(/[%_\\]/g, "").trim().slice(0, 120);
      const plan = PLANS.includes(body.plan) ? body.plan : "";
      const limit = Math.min(Math.max(Number(body.limit) || 25, 1), 100);
      const offset = Math.max(Number(body.offset) || 0, 0);
      const { data, error } = await db.rpc("admin_find_users", { p_query: q, p_plan: plan, p_limit: limit, p_offset: offset });
      if (error) throw error;
      const rows = (data ?? []) as Array<Record<string, unknown>>;
      return json({ total: Number(rows[0]?.total ?? 0), users: rows.map(({ total: _t, ...r }) => r) });
    }

    if (action === "creators") {
      const { data, error } = await db.rpc("admin_creators");
      if (error) throw error;
      return json({ creators: data ?? [] });
    }

    // ---------- Cupons de promoção ----------
    if (action === "coupons") {
      const { data, error } = await db.rpc("admin_coupons");
      if (error) throw error;
      return json({ coupons: data ?? [] });
    }
    if (action === "coupon_save") {
      const c = (body.coupon ?? {}) as Record<string, unknown>;
      const code = String(c.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!/^[A-Z0-9]{3,20}$/.test(code)) return fail("codigo", "O código precisa ter de 3 a 20 letras ou números, sem espaço.");
      const kind = c.kind === "pct" ? "pct" : "valor";
      const amount = Math.round(Number(c.amount) * 100) / 100;
      if (!(amount > 0)) return fail("valor", "Informe o valor do desconto.");
      if (kind === "pct" && amount > 90) return fail("valor", "O desconto em % vai até 90%.");
      if (kind === "valor" && amount > 5000) return fail("valor", "Desconto alto demais.");
      const applies = ["tudo", "planos", "horas"].includes(String(c.applies)) ? String(c.applies) : "tudo";
      const maxUses = c.maxUses === null || c.maxUses === "" || c.maxUses === undefined ? null : Math.max(1, Math.floor(Number(c.maxUses)));
      const expires = c.expiresAt ? new Date(String(c.expiresAt)) : null;
      if (expires && isNaN(expires.getTime())) return fail("validade", "Data de validade inválida.");
      const row = {
        code,
        kind,
        amount,
        applies,
        min_price: Math.max(0, Number(c.minPrice) || 0),
        max_uses: maxUses !== null && Number.isFinite(maxUses) ? maxUses : null,
        once_per_user: c.oncePerUser !== false,
        first_purchase_only: c.firstPurchaseOnly === true,
        expires_at: expires ? expires.toISOString() : null,
        active: c.active !== false,
        note: typeof c.note === "string" ? c.note.slice(0, 200).trim() || null : null,
      };
      if (body.isNew) {
        const { error } = await db.from("coupons").insert({ ...row, created_by: adminEmail });
        if (error) {
          if (String(error.code) === "23505") return fail("codigo", "Já existe um cupom com esse código.");
          throw error;
        }
      } else {
        const { error } = await db.from("coupons").update(row).eq("code", code);
        if (error) throw error;
      }
      await db.from("admin_actions").insert({ user_id: null, admin_email: adminEmail, action: body.isNew ? "cupom_criado" : "cupom_editado", details: row });
      const { data } = await db.rpc("admin_coupons");
      return json({ coupons: data ?? [] });
    }
    if (action === "coupon_active" || action === "coupon_delete") {
      const code = String(body.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (action === "coupon_active") {
        const { error } = await db.from("coupons").update({ active: body.active === true }).eq("code", code);
        if (error) throw error;
      } else {
        // Cupom já usado não some (mantém o histórico): só é desativado
        const { count } = await db.from("coupon_redemptions").select("id", { count: "exact", head: true }).eq("code", code);
        if ((count ?? 0) > 0) await db.from("coupons").update({ active: false }).eq("code", code);
        else await db.from("coupons").delete().eq("code", code);
      }
      await db.from("admin_actions").insert({ user_id: null, admin_email: adminEmail, action: action === "coupon_delete" ? "cupom_apagado" : body.active ? "cupom_ativado" : "cupom_pausado", details: { code } });
      const { data } = await db.rpc("admin_coupons");
      return json({ coupons: data ?? [] });
    }

    if (!needUser()) return fail("conta", "Conta inválida.");

    // Transforma a conta em criador (ou atualiza os benefícios)
    if (action === "creator_set") {
      const code = String(body.code ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!/^[A-Z0-9]{3,16}$/.test(code)) return fail("codigo", "O código precisa ter de 3 a 16 letras ou números, sem espaço.");
      const clampInt = (v: unknown, min: number, max: number, def: number) => {
        const n = Math.round(Number(v));
        return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
      };
      const row = {
        user_id: userId,
        code,
        active: body.active !== false,
        referrer_seconds: clampInt(body.referrerHours, 0, 50, 5) * 3600,
        referred_seconds: clampInt(body.referredHours, 0, 20, 2) * 3600,
        discount_pct: clampInt(body.discountPct, 0, 50, 15),
        commission_pct: clampInt(body.commissionPct, 0, 50, 20),
      };
      // O código não pode ser igual ao de outro criador nem ao código comum de alguém
      const { data: clash } = await db.from("creators").select("user_id").eq("code", code).neq("user_id", userId).maybeSingle();
      const { data: clash2 } = await db.from("profiles").select("id").eq("referral_code", code).neq("id", userId).maybeSingle();
      if (clash || clash2) return fail("codigo_em_uso", "Esse código já está em uso. Escolha outro.");
      const { error } = await db.from("creators").upsert(row, { onConflict: "user_id" });
      if (error) throw error;
      await db.from("admin_actions").insert({ user_id: userId, admin_email: adminEmail, action: "criador_definido", details: row, note: note || null });
      await db.rpc("refresh_account", { p_user: userId });
      return json({ ok: true });
    }

    if (action === "creator_off") {
      const { error } = await db.from("creators").update({ active: false }).eq("user_id", userId);
      if (error) throw error;
      await db.from("admin_actions").insert({ user_id: userId, admin_email: adminEmail, action: "criador_desativado", note: note || null });
      await db.rpc("refresh_account", { p_user: userId });
      return json({ ok: true });
    }

    if (action === "detail") return json(await detail(db, userId));

    if (action === "hours") {
      const hours = Number(body.hours);
      if (!Number.isFinite(hours) || hours === 0 || Math.abs(hours) > MAX_HOURS) return fail("horas", `Informe entre -${MAX_HOURS} e ${MAX_HOURS} horas (diferente de zero).`);
      const { error } = await db.rpc("admin_adjust_hours", { p_user: userId, p_seconds: Math.round(hours * 3600), p_admin: adminEmail, p_note: note });
      if (error) throw error;
      return json(await detail(db, userId));
    }

    if (action === "plan" || action === "extend") {
      const plan = String(body.plan ?? "");
      const days = Math.round(Number(body.days) || 0);
      if (action === "plan" && !PLANS.includes(plan)) return fail("plano", "Plano inválido.");
      if ((action === "extend" || plan !== "free") && (days < 1 || days > 3660)) return fail("dias", "Informe de 1 a 3660 dias.");

      // Tirar o plano: cancela também a renovação no Mercado Pago, para não cobrar de novo
      if (action === "plan" && plan === "free") {
        const cancelled = await cancelRecurring(db, userId);
        if (cancelled === "erro") return fail("provedor", "Não consegui cancelar a renovação no Mercado Pago. Tente de novo.", 502);
      }
      const { error } = await db.rpc("admin_set_plan", {
        p_user: userId,
        p_plan: action === "extend" ? "free" : plan, // ignorado no modo extend
        p_days: days,
        p_mode: action === "extend" ? "extend" : "set",
        p_admin: adminEmail,
        p_note: note,
      });
      if (error) throw error;
      return json(await detail(db, userId));
    }

    if (action === "cancel_renewal") {
      const r = await cancelRecurring(db, userId);
      if (r === "sem") return fail("sem_assinatura", "Esta conta não tem renovação automática.");
      if (r === "erro") return fail("provedor", "Não consegui cancelar no Mercado Pago. Tente de novo.", 502);
      await db.from("profiles").update({ plan_status: "cancelled" }).eq("id", userId);
      await db.from("admin_actions").insert({ user_id: userId, admin_email: adminEmail, action: "renovacao_cancelada", note: note || null });
      return json(await detail(db, userId));
    }

    return fail("acao", "Ação desconhecida.");
  } catch (e) {
    const msg = e instanceof Error ? e.message : (e as { message?: string })?.message ?? String(e);
    console.error("admin-users", action, msg);
    const known: Record<string, string> = {
      conta_nao_encontrada: "Conta não encontrada.",
      sem_plano_para_estender: "Esta conta está no plano Grátis: defina um plano em vez de estender.",
      dias_invalidos: "Informe de 1 a 3660 dias.",
      plano_invalido: "Plano inválido.",
    };
    const k = Object.keys(known).find((c) => msg.includes(c));
    return fail(k ?? "erro", k ? known[k] : "Não consegui concluir. Tente de novo.", k ? 400 : 500);
  }
});

async function cancelRecurring(db: ReturnType<typeof admin>, userId: string): Promise<"ok" | "sem" | "erro"> {
  const { data } = await db.from("profiles").select("mp_preapproval_id").eq("id", userId).single();
  if (!data?.mp_preapproval_id) return "sem";
  try {
    await mp(`/preapproval/${data.mp_preapproval_id}`, { method: "PUT", body: JSON.stringify({ status: "cancelled" }) });
    return "ok";
  } catch {
    return "erro";
  }
}

async function detail(db: ReturnType<typeof admin>, userId: string) {
  await db.rpc("refresh_account", { p_user: userId });
  const [{ data: u }, { data: profile }, { data: payments }, { data: actions }, { data: usage }] = await Promise.all([
    db.auth.admin.getUserById(userId),
    db.from("profiles").select("*").eq("id", userId).single(),
    db.from("payments").select("id, product, amount, method, status, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(20),
    db.from("admin_actions").select("id, admin_email, action, details, note, created_at").eq("user_id", userId).order("created_at", { ascending: false }).limit(30),
    db.from("usage_events").select("audio_seconds, created_at").eq("user_id", userId).eq("kind", "transcribe").order("created_at", { ascending: false }).limit(500),
  ]);
  if (!profile) throw new Error("conta_nao_encontrada");

  const usedTotal = (usage ?? []).reduce((n, r) => n + Number(r.audio_seconds ?? 0), 0);
  const { data: allowance } = await db.rpc("plan_allowance", { p_plan: profile.plan });

  return {
    user: {
      id: userId,
      email: u.user?.email ?? "—",
      createdAt: u.user?.created_at ?? profile.created_at,
      lastSignIn: u.user?.last_sign_in_at ?? null,
      confirmed: !!u.user?.email_confirmed_at,
    },
    profile: {
      plan: profile.plan,
      planPeriod: profile.plan_period,
      planMethod: profile.plan_method,
      planStatus: profile.plan_status,
      planExpiresAt: profile.plan_expires_at,
      creditsSeconds: profile.credits_seconds,
      extraSeconds: profile.extra_seconds,
      allowanceSeconds: Number(allowance ?? 0),
      cycleStart: profile.cycle_start,
      hasSubscription: !!profile.mp_preapproval_id,
      trialClaimed: !!profile.trial_claimed,
      termsVersion: profile.terms_version,
    },
    usage: { analyses: (usage ?? []).length, seconds: usedTotal, last: usage?.[0]?.created_at ?? null },
    payments: payments ?? [],
    actions: actions ?? [],
  };
}
