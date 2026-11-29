-- DOMINATION live commentator: usage log + spend caps.
-- Written and read only by the `commentate` edge function (service role).
-- RLS is on with NO policies, so anon/authenticated roles can do nothing.

create table if not exists public.commentary_usage (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  match_id text not null,
  ip_hash text not null,
  beat text not null,
  status text not null default 'pending', -- pending | ok | refusal | error | capped
  input_tokens integer,
  output_tokens integer
);

create index if not exists commentary_usage_created_idx on public.commentary_usage (created_at);
create index if not exists commentary_usage_match_idx on public.commentary_usage (match_id);
create index if not exists commentary_usage_ip_idx on public.commentary_usage (ip_hash, created_at);

alter table public.commentary_usage enable row level security;
-- Intentionally no policies.
