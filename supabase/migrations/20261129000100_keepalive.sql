-- =============================================================================
-- Keep-alive: manter o projeto do Supabase (plano gratuito) sempre ativo
-- =============================================================================
-- O plano gratuito pausa o projeto depois de 7 dias sem uso. A rotina do GitHub
-- Actions (.github/workflows/keepalive.yml) chama public.keepalive() duas vezes
-- por dia pela API, com a chave pública do app. A função faz uma atualização
-- mínima: grava a hora da última chamada numa tabela de uma linha só.
-- Não lê nem expõe dados das famílias.
-- =============================================================================

create table if not exists public.app_heartbeat (
  id         int primary key default 1 check (id = 1),
  last_ping  timestamptz not null default now(),
  pings      bigint not null default 0
);

alter table public.app_heartbeat enable row level security;
-- Sem políticas: ninguém lê/escreve direto; só pela função abaixo.

create or replace function public.keepalive()
returns timestamptz
language sql
security definer
set search_path = ''
as $$
  insert into public.app_heartbeat (id, last_ping, pings) values (1, now(), 1)
  on conflict (id) do update set last_ping = now(), pings = public.app_heartbeat.pings + 1
  returning last_ping;
$$;

revoke execute on function public.keepalive() from public;
grant execute on function public.keepalive() to anon, authenticated;

select public.keepalive();
