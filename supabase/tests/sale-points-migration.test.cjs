const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const setupSql = fs.readFileSync(path.join(__dirname, '../../supabase_setup.sql'), 'utf8');
const baseSchema = setupSql.split('-- MIGRATION: 202609020002_security_rpc_storage.sql', 1)[0].trim();
const migration = fs.readFileSync(path.join(__dirname, '../migrations/20261129132643_skip_points_for_gift_products.sql'), 'utf8');

test('checkout skips earnings only for products with gifts in that order', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role authenticated;
    create schema auth;
    create table auth.users (id uuid primary key);
    insert into auth.users (id) values ('00000000-0000-0000-0000-000000000001');
    create function auth.uid() returns uuid language sql stable
      as $$select '00000000-0000-0000-0000-000000000001'::uuid$$;
    create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
  `);
  await db.exec(baseSchema);
  await db.exec(`
    alter table public.profiles add column is_active boolean not null default true;
    insert into public.profiles (user_id, role) values (auth.uid(), 'staff');
    insert into public.products (id, name, price) values (1, 'Product A', 35), (2, 'Product B', 10);
    insert into public.customers (id, name, normalized_name) values ('customer', 'Customer', 'customer');
    insert into public.point_ledger (id, idempotency_key, customer_id, product_id, delta, reason)
      values ('opening-balance', 'opening-balance', 'customer', 1, 26, 'legacy_import');
  `);
  await db.exec(migration);

  async function commitSale(order, key) {
    const result = await db.query('select public.commit_sale($1::jsonb, $2) as sale', [JSON.stringify(order), key]);
    return result.rows[0].sale;
  }

  const mixedOrder = {
    id: 'mixed',
    customer_id: 'customer',
    items: [
      { id: 'mixed-a', product_id: 1, qty: 4 },
      { id: 'mixed-b', product_id: 2, qty: 3 },
    ],
    point_uses: [{ product_id: 1, points: 26 }],
    free_items: [{ product_id: 1, qty: 1 }],
  };
  const sale = await commitSale(mixedOrder, 'key-mixed');
  assert.equal(sale.total_qty, 7);
  assert.equal(sale.total, 170);
  assert.deepEqual(sale.point_balances, { 1: 0, 2: 3 });

  const replay = await commitSale(mixedOrder, 'key-mixed');
  assert.equal(replay.idempotent_replay, true);
  assert.deepEqual(replay.point_balances, { 1: 0, 2: 3 });

  const ledger = await db.query(`
    select product_id::integer, delta, reason from public.point_ledger
    where order_id = 'mixed' order by product_id, reason
  `);
  assert.deepEqual(ledger.rows, [
    { product_id: 1, delta: -26, reason: 'redeem' },
    { product_id: 2, delta: 3, reason: 'sale' },
  ]);
  const stock = await db.query(`
    select (select qty from public.order_items where id = 'mixed-a') +
           (select qty from public.order_free_items where order_id = 'mixed' and product_id = 1) as qty
  `);
  assert.equal(stock.rows[0].qty, 5);

  const paidOnly = await commitSale({
    id: 'paid-only',
    customer_id: 'customer',
    items: [{ id: 'paid-only-a', product_id: 1, qty: 2 }],
  }, 'key-paid-only');
  assert.deepEqual(paidOnly.point_balances, { 1: 2, 2: 3 });
});
