-- Juiz final dos clipes: registra o uso para limitar abusos.
alter table public.usage_events drop constraint if exists usage_events_kind_check;
alter table public.usage_events add constraint usage_events_kind_check check (kind in ('transcribe', 'analyze', 'vision', 'judge'));
