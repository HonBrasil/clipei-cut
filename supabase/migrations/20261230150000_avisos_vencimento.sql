-- Avisos por e-mail (Resend) para quem tem plano pré-pago: perto de vencer e logo depois de vencer.
-- Começa DESLIGADO: só envia depois de "update public.notice_settings set enabled = true;".

create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;

create table if not exists public.notice_settings (
  id boolean primary key default true check (id),
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);
insert into public.notice_settings (id) values (true) on conflict (id) do nothing;
alter table public.notice_settings enable row level security; -- sem políticas: só o servidor acessa

-- Um registro por aviso. O id também é o código do botão "Renovar" do e-mail.
create table if not exists public.plan_notices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  stage text not null check (stage in ('lembrete', 'vespera', 'vencido')),
  plan_expires_at timestamptz not null,
  product text not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'error')),
  attempts integer not null default 1,
  resend_id text,
  error text,
  order_nsu text references public.checkout_orders (order_nsu) on delete set null,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  unique (user_id, stage, plan_expires_at) -- cada aviso sai uma única vez por vencimento
);
alter table public.plan_notices enable row level security; -- sem políticas: só o servidor acessa

-- Quem deve receber aviso agora. Dias contados no calendário de Brasília.
--   lembrete: faltam de 5 a 3 dias · vespera: vence amanhã (ou hoje) · vencido: venceu há 1 a 3 dias
-- Só entra quem já pagou um plano. Ficam de fora: grátis, cortesia, plano de criador, membro de grupo
-- (quem paga é o dono) e assinatura antiga com renovação automática.
create or replace function public.plan_notices_due(p_now timestamptz default now())
returns table (user_id uuid, email text, name text, stage text, product text, plan_expires_at timestamptz, days integer)
language sql
stable
security definer set search_path = public
as $$
  with base as (
    select p.id, u.email::text as email,
           -- o nome padrão é o começo do e-mail: nesse caso, melhor não usar
           nullif(p.display_name, split_part(u.email, '@', 1)) as display_name, p.plan, p.plan_method, p.plan_status, p.plan_expires_at,
           (p.plan_expires_at at time zone 'America/Sao_Paulo')::date - (p_now at time zone 'America/Sao_Paulo')::date as days,
           (select y.product from public.payments y
             where y.user_id = p.id and y.status = 'approved' and y.product ~ '^(criador|pro|studio)_([a-z]+_)?(mensal|anual)$'
             order by y.created_at desc limit 1) as product
      from public.profiles p
      join auth.users u on u.id = p.id
     where p.plan_expires_at between p_now - interval '5 days' and p_now + interval '7 days'
       and u.email is not null
       and not exists (select 1 from public.group_members gm join public.groups g on g.id = gm.group_id
                        where gm.user_id = p.id and g.owner_id <> p.id)
  ), staged as (
    select b.*,
           case
             when b.plan <> 'free' and b.plan_method = 'avulso' and b.plan_expires_at > p_now and b.days between 3 and 5 then 'lembrete'
             when b.plan <> 'free' and b.plan_method = 'avulso' and b.plan_expires_at > p_now and b.days between 0 and 1 then 'vespera'
             when b.plan_expires_at <= p_now and b.days between -3 and -1
              and ((b.plan = 'free' and b.plan_status = 'expired') or b.plan_method = 'avulso') then 'vencido'
           end as stage
      from base b
     where b.product is not null
  )
  select s.id, s.email, s.display_name, s.stage, s.product, s.plan_expires_at, s.days
    from staged s
   where s.stage is not null
     and not exists (select 1 from public.plan_notices n
                      where n.user_id = s.id and n.stage = s.stage and n.plan_expires_at = s.plan_expires_at
                        and (n.status = 'sent' or n.attempts >= 6))
   order by s.plan_expires_at
$$;

-- Reserva o aviso antes de enviar. Devolve nulo se ele já saiu.
create or replace function public.claim_plan_notice(p_user uuid, p_stage text, p_expires timestamptz, p_product text)
returns uuid
language sql
security definer set search_path = public
as $$
  insert into public.plan_notices as n (user_id, stage, plan_expires_at, product)
  values (p_user, p_stage, p_expires, p_product)
  on conflict (user_id, stage, plan_expires_at) do update
     set attempts = n.attempts + 1, product = excluded.product
   where n.status <> 'sent' and n.attempts < 6
  returning n.id
$$;

-- Senha interna entre o agendador do banco e a função (criada aqui, ninguém precisa copiar)
select vault.create_secret(encode(extensions.gen_random_bytes(32), 'hex'), 'plan_notices_key', 'Agendador dos avisos de vencimento')
 where not exists (select 1 from vault.secrets where name = 'plan_notices_key');

create or replace function public.check_notices_key(p_key text)
returns boolean
language sql
stable
security definer set search_path = public
as $$
  select exists (select 1 from vault.decrypted_secrets where name = 'plan_notices_key' and decrypted_secret = p_key)
$$;

create or replace function public.call_plan_notices(p_body jsonb default '{}'::jsonb)
returns bigint
language sql
security definer set search_path = public
as $$
  select net.http_post(
    url := 'https://cnnouuyaduqwdrhkxpkx.supabase.co/functions/v1/plan-notices',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-notices-key', (select decrypted_secret from vault.decrypted_secrets where name = 'plan_notices_key')),
    body := p_body,
    timeout_milliseconds := 60000
  )
$$;

-- Chamada pelo agendador: não faz nada se estiver desligado ou se não houver ninguém para avisar
create or replace function public.run_plan_notices()
returns void
language plpgsql
security definer set search_path = public
as $$
begin
  if not coalesce((select enabled from public.notice_settings), false) then return; end if;
  if not exists (select 1 from public.plan_notices_due()) then return; end if;
  perform public.call_plan_notices();
end;
$$;

revoke all on function public.plan_notices_due(timestamptz) from public, anon, authenticated;
revoke all on function public.claim_plan_notice(uuid, text, timestamptz, text) from public, anon, authenticated;
revoke all on function public.check_notices_key(text) from public, anon, authenticated;
revoke all on function public.call_plan_notices(jsonb) from public, anon, authenticated;
revoke all on function public.run_plan_notices() from public, anon, authenticated;
grant execute on function public.plan_notices_due(timestamptz) to service_role;
grant execute on function public.claim_plan_notice(uuid, text, timestamptz, text) to service_role;
grant execute on function public.check_notices_key(text) to service_role;

-- Todo dia às 10h de Brasília; 13h e 16h só pegam o que falhou
select cron.schedule('avisos-vencimento', '0 13,16,19 * * *', 'select public.run_plan_notices()');
