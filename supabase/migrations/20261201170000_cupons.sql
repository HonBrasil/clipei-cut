-- Cupons de promoção: criados no painel admin, aplicados pelo usuário antes de pagar.
-- O desconto é recalculado no servidor (checkout) e o uso só conta quando o pagamento é aprovado.

create table if not exists public.coupons (
  code text primary key check (code ~ '^[A-Z0-9]{3,20}$'),
  kind text not null check (kind in ('valor', 'pct')),          -- valor = R$ de desconto · pct = % de desconto
  amount numeric(10, 2) not null check (amount > 0),
  applies text not null default 'tudo' check (applies in ('tudo', 'planos', 'horas')),
  min_price numeric(10, 2) not null default 0 check (min_price >= 0), -- só vale em compras a partir deste valor
  max_uses integer check (max_uses is null or max_uses > 0),           -- null = sem limite
  once_per_user boolean not null default true,
  first_purchase_only boolean not null default false,
  expires_at timestamptz,
  active boolean not null default true,
  note text,
  created_by text,
  created_at timestamptz not null default now(),
  constraint coupons_pct_max check (kind <> 'pct' or amount <= 90)
);
alter table public.coupons enable row level security; -- sem políticas: só o servidor acessa

create table if not exists public.coupon_redemptions (
  id bigserial primary key,
  code text not null references public.coupons (code) on delete cascade,
  user_id uuid references auth.users (id) on delete set null,
  order_nsu text unique,
  amount_off numeric(10, 2) not null default 0,
  created_at timestamptz not null default now()
);
create index if not exists coupon_redemptions_code_idx on public.coupon_redemptions (code);
create index if not exists coupon_redemptions_user_idx on public.coupon_redemptions (user_id, code);
alter table public.coupon_redemptions enable row level security;

alter table public.checkout_orders add column if not exists coupon text;
alter table public.checkout_orders add column if not exists coupon_off numeric(10, 2) not null default 0;

-- Confere se o cupom pode ser usado por esta conta. Devolve a regra (o preço é calculado no checkout).
create or replace function public.coupon_check(p_user uuid, p_code text)
returns jsonb
language plpgsql stable security definer set search_path = public
as $$
declare
  c public.coupons;
  v_code text := upper(regexp_replace(coalesce(p_code, ''), '[^A-Za-z0-9]', '', 'g'));
  used integer;
begin
  select * into c from public.coupons where code = v_code;
  if not found or not c.active then
    return jsonb_build_object('ok', false, 'reason', 'nao_encontrado');
  end if;
  if c.expires_at is not null and c.expires_at < now() then
    return jsonb_build_object('ok', false, 'reason', 'expirado');
  end if;
  if c.max_uses is not null then
    select count(*) into used from public.coupon_redemptions where code = c.code;
    if used >= c.max_uses then
      return jsonb_build_object('ok', false, 'reason', 'esgotado');
    end if;
  end if;
  if c.once_per_user and exists (select 1 from public.coupon_redemptions where code = c.code and user_id = p_user) then
    return jsonb_build_object('ok', false, 'reason', 'ja_usado');
  end if;
  if c.first_purchase_only and exists (select 1 from public.payments where user_id = p_user and status = 'approved' and amount > 1) then
    return jsonb_build_object('ok', false, 'reason', 'so_primeira_compra');
  end if;
  return jsonb_build_object(
    'ok', true, 'code', c.code, 'kind', c.kind, 'amount', c.amount, 'applies', c.applies,
    'minPrice', c.min_price, 'expiresAt', c.expires_at
  );
end;
$$;

-- Versão para o app: sempre da própria conta
create or replace function public.check_coupon(p_code text)
returns jsonb
language sql stable security definer set search_path = public
as $$
  select case when auth.uid() is null then jsonb_build_object('ok', false, 'reason', 'login')
              else public.coupon_check(auth.uid(), p_code) end
$$;

-- Registra o uso (chamado pelo aviso de pagamento aprovado)
create or replace function public.redeem_coupon(p_code text, p_user uuid, p_order text, p_off numeric)
returns void
language sql security definer set search_path = public
as $$
  insert into public.coupon_redemptions (code, user_id, order_nsu, amount_off)
  select p_code, p_user, p_order, coalesce(p_off, 0)
   where exists (select 1 from public.coupons where code = p_code)
  on conflict (order_nsu) do nothing
$$;

-- Lista para o painel admin, com usos e quanto já vendeu
create or replace function public.admin_coupons()
returns table (code text, kind text, amount numeric, applies text, min_price numeric, max_uses integer, once_per_user boolean,
               first_purchase_only boolean, expires_at timestamptz, active boolean, note text, created_at timestamptz,
               uses bigint, discount_total numeric, revenue numeric)
language sql stable security definer set search_path = public
as $$
  select c.code, c.kind, c.amount, c.applies, c.min_price, c.max_uses, c.once_per_user, c.first_purchase_only,
         c.expires_at, c.active, c.note, c.created_at,
         (select count(*) from public.coupon_redemptions r where r.code = c.code),
         (select coalesce(sum(r.amount_off), 0) from public.coupon_redemptions r where r.code = c.code),
         (select coalesce(sum(o.amount_cents), 0) / 100.0 from public.checkout_orders o where o.coupon = c.code and o.status = 'paid')
    from public.coupons c
   order by c.active desc, c.created_at desc
$$;

revoke all on function public.coupon_check(uuid, text) from public, anon, authenticated;
revoke all on function public.redeem_coupon(text, uuid, text, numeric) from public, anon, authenticated;
revoke all on function public.admin_coupons() from public, anon, authenticated;
revoke all on function public.check_coupon(text) from public, anon;
grant execute on function public.check_coupon(text) to authenticated;
grant execute on function public.coupon_check(uuid, text) to service_role;
grant execute on function public.redeem_coupon(text, uuid, text, numeric) to service_role;
grant execute on function public.admin_coupons() to service_role;
