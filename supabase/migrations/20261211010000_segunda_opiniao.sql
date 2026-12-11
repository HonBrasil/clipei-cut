-- Segunda opinião da detecção de jogadas (modelo mais forte só nos momentos mais promissores).
alter table public.usage_events drop constraint if exists usage_events_kind_check;
alter table public.usage_events add constraint usage_events_kind_check check (kind in ('transcribe', 'analyze', 'vision', 'vision2', 'judge'));
