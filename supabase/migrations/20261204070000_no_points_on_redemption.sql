-- Keep the deployed checkout logic and grants. Change only the sale credit,
-- leaving paid items, free items, redemptions and historical entries intact.
do $migration$
declare
  definition text := replace(
    pg_get_functiondef('public.commit_sale(jsonb,text,text)'::regprocedure),
    E'\r\n',
    E'\n'
  );
  credit text := replace($credit$insert into public.point_ledger (
      id,
      idempotency_key,
      customer_id,
      product_id,
      delta,
      reason,
      order_id,
      created_by
    ) values (
      v_order_id || ':ledger:sale:' || v_product_id::text,
      p_idempotency_key || ':sale:' || v_product_id::text,
      v_customer_id,
      v_product_id,
      v_qty,
      'sale',
      v_order_id,
      v_user_id
    );$credit$, E'\r\n', E'\n');
  guarded_credit text :=
    'if jsonb_array_length(v_point_uses) = 0 then' || E'\n' ||
    '      ' || replace(credit, E'\n', E'\n  ') || E'\n' ||
    '    end if;';
begin
  if position(guarded_credit in definition) > 0 then
    return;
  end if;
  if array_length(string_to_array(definition, credit), 1) is distinct from 2 then
    raise exception 'Unexpected commit_sale sale credit. Review the function before applying this migration.';
  end if;
  execute replace(definition, credit, guarded_credit);
end;
$migration$;
