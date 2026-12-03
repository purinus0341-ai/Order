-- Stop rather than wrapping a different version of this production function.
do $$
begin
  if to_regprocedure('public.create_stock_snapshot(jsonb,text)') is null or
     md5(regexp_replace(pg_get_functiondef('public.create_stock_snapshot(jsonb,text)'::regprocedure), '[[:space:]]+', '', 'g')) <> '2d43488d45c63f3b0f6f0eff35708ea4' then
    raise exception 'Unexpected create_stock_snapshot definition; review migration before applying';
  end if;
end;
$$;

-- Capture the system balance shown to the cashier along with each count.
-- Existing snapshots remain NULL because their historical balance was not saved.
alter table public.stock_snapshot_items
  add column system_qty integer check (system_qty is null or system_qty >= 0);

-- Retain the existing implementation and its idempotency semantics, but do not
-- expose it as a separate RPC. The wrapper adds the balance in the same transaction.
alter function public.create_stock_snapshot(jsonb, text) rename to create_stock_snapshot_without_system_qty;
revoke all on function public.create_stock_snapshot_without_system_qty(jsonb, text) from public, anon, authenticated;

create function public.create_stock_snapshot(p_snapshot jsonb, p_idempotency_key text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  result jsonb;
  item jsonb;
  item_id text;
  product_id_value bigint;
  system_qty_value integer;
  affected integer;
begin
  if auth.uid() is null or coalesce(public.current_app_role(), '') not in ('admin', 'staff') then
    raise exception using errcode = 'P0001', message = 'not_authorized';
  end if;

  result := public.create_stock_snapshot_without_system_qty(p_snapshot, p_idempotency_key);
  if coalesce((result ->> 'idempotent_replay')::boolean, false) then
    return result;
  end if;

  for item in select value from jsonb_array_elements(coalesce(p_snapshot -> 'items', '[]'::jsonb)) loop
    if item ? 'system_qty' and jsonb_typeof(item -> 'system_qty') <> 'null' then
      item_id := btrim(coalesce(item ->> 'id', ''));
      product_id_value := (item ->> 'product_id')::bigint;
      system_qty_value := (item ->> 'system_qty')::integer;
      if system_qty_value < 0 then
        raise exception using errcode = 'P0001', message = 'invalid_system_qty';
      end if;
      update public.stock_snapshot_items
      set system_qty = system_qty_value
      where id = item_id and snapshot_id = result ->> 'snapshot_id' and product_id = product_id_value;
      get diagnostics affected = row_count;
      if affected <> 1 then
        raise exception using errcode = 'P0001', message = 'stock_item_mismatch';
      end if;
    end if;
  end loop;
  return result;
end;
$$;

revoke all on function public.create_stock_snapshot(jsonb, text) from public, anon;
grant execute on function public.create_stock_snapshot(jsonb, text) to authenticated;
