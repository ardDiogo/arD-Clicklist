-- Testes: corrigir a data da compra.
\set ON_ERROR_STOP on
\set QUIET on

\ir _helpers.sql

insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-00000000000a', 'diogo@example.com'),
  ('00000000-0000-0000-0000-00000000000c', 'outra@example.com');
set role authenticated;
select tests.login('00000000-0000-0000-0000-00000000000a');
select public.create_household('Casa A') as hh \gset
select public.create_purchase_draft(:'hh', 'photo', '{"store_name":"Mart Minas","purchased_at":"2026-05-12T10:35:00-03:00","items":[{"description":"ARROZ","quantity":"1","total":"10"}]}'::jsonb) as p \gset
select public.confirm_purchase(:'p') \gset
select public.set_purchase_date(:'p', '2026-12-05T10:35:00-03:00');
select tests.eq((select (purchased_at at time zone 'America/Sao_Paulo')::text from public.purchases where id = :'p'), '2026-12-05 10:35:00',
                'compra confirmada: data corrigida para 05/12');
select tests.expect_error(format($$ select public.set_purchase_date(%L, now() + interval '30 days') $$, :'p'), 'futuro');
select tests.expect_error(format($$ select public.set_purchase_date(%L, null) $$, :'p'), 'Informe');
select tests.login('00000000-0000-0000-0000-00000000000c');
select tests.expect_error(format($$ select public.set_purchase_date(%L, '2026-12-01') $$, :'p'), 'não encontrada');

\echo 'Data da compra: todos os testes passaram.'
