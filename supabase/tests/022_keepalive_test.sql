-- Testes: keep-alive.
\set ON_ERROR_STOP on
\set QUIET on

\ir _helpers.sql

set role anon;
select public.keepalive() \gset
select public.keepalive() \gset
reset role;
select tests.eq((select pings from public.app_heartbeat)::int, 3, 'cada chamada atualiza a linha (migration + 2 chamadas)');
select tests.eq((select count(*) from public.app_heartbeat)::int, 1, 'uma linha só');
set role anon;
select tests.expect_error('select * from public.app_heartbeat', 'permission denied');
reset role;

\echo 'Keep-alive: todos os testes passaram.'
