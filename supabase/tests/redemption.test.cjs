const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

test('redeeming points disables earning across the entire bill', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('00000000-0000-0000-0000-000000000001');
    create function auth.uid() returns uuid language sql stable as $$select id from auth.users$$;
    create function auth.role() returns text language sql stable as $$select 'authenticated'::text$$;
    create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean);
    create table storage.objects(bucket_id text);
  `);
  const setup = fs.readFileSync(path.join(__dirname, '../../supabase_setup.sql'), 'utf8');
  const migration = '20261204070000_no_points_on_redemption.sql';
  const sql = fs.readFileSync(path.join(__dirname, '../migrations', migration), 'utf8');
  assert.ok(setup.includes(sql));
  await db.exec(setup);
  await db.exec(sql); // Already installed by the full setup.
  await db.exec(`
    insert into public.profiles(user_id, role) values (auth.uid(), 'admin');
    insert into public.customers(id, name, normalized_name) values ('c', 'Test', 'test');
    set role authenticated;
  `);
  async function sale(id, quantities, points = 0) {
    const order = {
      id, customer_id: 'c',
      items: quantities.map((qty, i) => ({ id: id + i, product_id: 3 + i, qty })),
      point_uses: points ? [{product_id: 3, points}] : [],
      free_items: points ? [{product_id: 3, qty: 1}] : []
    };
    return (await db.query('select public.commit_sale($1::jsonb, $2) as result',
      [JSON.stringify(order), id])).rows[0].result;
  }
  assert.deepEqual((await sale('paid', [16, 157])).point_balances, {3: 16, 4: 157});
  const mixed = await sale('mixed', [2, 1], 6);
  assert.deepEqual(mixed.point_balances, {3: 10, 4: 157});
  assert.equal(mixed.total_qty, 3);
  assert.equal(mixed.total, 125);
  const gifts = await db.query("select qty from public.order_free_items where order_id = 'mixed'");
  assert.deepEqual(gifts.rows, [{qty: 1}]);
  const retry = await sale('mixed', [2, 1], 6);
  assert.equal(retry.idempotent_replay, true);
  assert.deepEqual(retry.point_balances, mixed.point_balances);
  const voided = await db.query("select public.void_order('mixed', 'void') as result");
  assert.deepEqual(voided.rows[0].result.point_balances, {3: 16, 4: 157});
  assert.deepEqual((await sale('free', [], 6)).point_balances, {3: 10, 4: 157});
  await assert.rejects(sale('insufficient', [1], 11), /insufficient_points/);
});

test('migration handles CRLF line endings in deployed commit_sale and SQL editor input', async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create table auth.users(id uuid primary key);
    insert into auth.users values ('00000000-0000-0000-0000-000000000001');
    create function auth.uid() returns uuid language sql stable as $$select id from auth.users$$;
    create function auth.role() returns text language sql stable as $$select 'authenticated'::text$$;
    create function auth.jwt() returns jsonb language sql stable as $$select '{}'::jsonb$$;
    create schema storage;
    create table storage.buckets(id text primary key, name text, public boolean);
    create table storage.objects(bucket_id text);
  `);
  const setup = fs.readFileSync(path.join(__dirname, '../../supabase_setup.sql'), 'utf8');
  const migration = '20261204070000_no_points_on_redemption.sql';
  const sql = fs.readFileSync(path.join(__dirname, '../migrations', migration), 'utf8');
  const beforeMigration = setup.slice(0, setup.indexOf('-- MIGRATION: ' + migration));
  // Simulate a production commit_sale saved via SQL Editor with Windows CRLF line endings.
  await db.exec(beforeMigration.replace(/\r?\n/g, '\r\n'));
  const crlfSql = sql.replace(/\r?\n/g, '\r\n');
  await db.exec(crlfSql);
  await db.exec(crlfSql); // Idempotent replay with CRLF input.
  await db.exec(`
    insert into public.profiles(user_id, role) values (auth.uid(), 'admin');
    insert into public.customers(id, name, normalized_name) values ('c', 'Test', 'test');
    set role authenticated;
  `);
  async function sale(id, quantities, points = 0) {
    const order = {
      id, customer_id: 'c',
      items: quantities.map((qty, i) => ({ id: id + i, product_id: 3 + i, qty })),
      point_uses: points ? [{product_id: 3, points}] : [],
      free_items: points ? [{product_id: 3, qty: 1}] : []
    };
    return (await db.query('select public.commit_sale($1::jsonb, $2) as result',
      [JSON.stringify(order), id])).rows[0].result;
  }
  assert.deepEqual((await sale('paid', [16, 157])).point_balances, {3: 16, 4: 157});
  assert.deepEqual((await sale('mixed', [2, 1], 6)).point_balances, {3: 10, 4: 157});
});

