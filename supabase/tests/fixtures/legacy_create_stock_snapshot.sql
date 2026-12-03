CREATE OR REPLACE FUNCTION public.create_stock_snapshot(p_snapshot jsonb, p_idempotency_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'pg_temp'
AS $function$
declare
  v_user_id uuid := auth.uid();
  v_role text;
  v_id text := btrim(coalesce(p_snapshot ->> 'id', ''));
  v_key text := btrim(coalesce(p_idempotency_key, ''));
  v_existing_id text;
  v_items jsonb := coalesce(p_snapshot -> 'items', '[]'::jsonb);
  v_item jsonb;
  v_item_id text;
  v_product_id bigint;
  v_qty integer;
  v_captured_at timestamptz := now();
begin
  if v_user_id is null then
    raise exception using errcode = 'P0001', message = 'not_authenticated';
  end if;

  select p.role into v_role
  from public.profiles as p
  where p.user_id = v_user_id;

  if v_role is null or v_role not in ('admin', 'staff') then
    raise exception using errcode = 'P0001', message = 'not_authorized';
  end if;
  if jsonb_typeof(p_snapshot) is distinct from 'object' then
    raise exception using errcode = 'P0001', message = 'invalid_stock_payload';
  end if;
  if v_id = '' then
    raise exception using errcode = 'P0001', message = 'missing_stock_snapshot_id';
  end if;
  if v_key = '' then
    raise exception using errcode = 'P0001', message = 'missing_idempotency_key';
  end if;
  if jsonb_typeof(v_items) is distinct from 'array' then
    raise exception using errcode = 'P0001', message = 'invalid_stock_items';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('orderapp:stock:' || v_key, 0));

  select s.id into v_existing_id
  from public.stock_snapshots as s
  where s.idempotency_key = v_key;

  if found then
    return jsonb_build_object('snapshot_id', v_existing_id, 'idempotent_replay', true);
  end if;

  if exists (select 1 from public.stock_snapshots where id = v_id) then
    raise exception using errcode = 'P0001', message = 'stock_snapshot_id_conflict';
  end if;

  if nullif(btrim(coalesce(p_snapshot ->> 'captured_at', '')), '') is not null then
    v_captured_at := (p_snapshot ->> 'captured_at')::timestamptz;
  end if;

  insert into public.stock_snapshots (
    id,
    captured_at,
    note,
    source_device_id,
    created_by,
    idempotency_key
  ) values (
    v_id,
    v_captured_at,
    nullif(p_snapshot ->> 'note', ''),
    nullif(p_snapshot ->> 'source_device_id', ''),
    v_user_id,
    v_key
  );

  for v_item in select value from jsonb_array_elements(v_items)
  loop
    v_item_id := btrim(coalesce(v_item ->> 'id', ''));
    if v_item_id = '' then
      raise exception using errcode = 'P0001', message = 'missing_stock_item_id';
    end if;

    v_product_id := (v_item ->> 'product_id')::bigint;
    v_qty := (v_item ->> 'qty')::integer;

    insert into public.stock_snapshot_items (id, snapshot_id, product_id, qty)
    values (v_item_id, v_id, v_product_id, v_qty);
  end loop;

  return jsonb_build_object('snapshot_id', v_id, 'idempotent_replay', false);
end;
$function$
