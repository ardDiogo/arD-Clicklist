-- =============================================================================
-- Corrigir a data da compra (também em compras confirmadas)
-- =============================================================================
-- A data só afeta relatórios (Financeiro, Inteligência, histórico de preços e a
-- média da lista); o estoque não muda. Não aceita datas no futuro.
-- =============================================================================

create or replace function public.set_purchase_date(p_purchase_id uuid, p_purchased_at timestamptz)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_p public.purchases%rowtype;
begin
  perform private.require_auth();
  select * into v_p from public.purchases where id = p_purchase_id;
  if not found or not private.can_edit(v_p.household_id) or v_p.status = 'discarded' then
    raise exception 'Compra não encontrada' using errcode = 'P0002';
  end if;
  if p_purchased_at is null then
    raise exception 'Informe a data da compra' using errcode = '22023';
  end if;
  if p_purchased_at > now() + interval '1 day' then
    raise exception 'A data da compra não pode estar no futuro' using errcode = '22023';
  end if;

  update public.purchases set purchased_at = p_purchased_at where id = p_purchase_id;
  perform private.audit(v_p.household_id, 'purchase.date_changed', 'purchase', p_purchase_id::text,
                        jsonb_build_object('from', v_p.purchased_at, 'to', p_purchased_at));
end;
$$;

revoke execute on function public.set_purchase_date(uuid, timestamptz) from public, anon;
grant execute on function public.set_purchase_date(uuid, timestamptz) to authenticated;
