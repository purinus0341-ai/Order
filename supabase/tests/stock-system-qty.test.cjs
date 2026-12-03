const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { PGlite } = require('@electric-sql/pglite');

const read = p => fs.readFileSync(path.join(__dirname, p), 'utf8');
async function setup(beforeMigration) {
  const db = new PGlite();
  await db.exec(`
    create role anon; create role authenticated;
    create schema auth;
    create function auth.uid() returns uuid language sql stable as $$select '00000000-0000-0000-0000-000000000001'::uuid$$;
    create function public.current_app_role() returns text language sql stable as $$select current_setting('test.role', true)$$;
    create table public.profiles(user_id uuid primary key, role text);
    insert into public.profiles values ('00000000-0000-0000-0000-000000000001', 'staff');
    create table public.stock_snapshots(id text primary key, captured_at timestamptz not null, note text, source_device_id text, created_by uuid, idempotency_key text unique);
    create table public.stock_snapshot_items(id text primary key, snapshot_id text not null references public.stock_snapshots(id), product_id bigint not null, qty integer not null);
  `);
  await db.exec(read('fixtures/legacy_create_stock_snapshot.sql'));
  try {
    if (beforeMigration) await beforeMigration(db);
    await db.exec(read('../migrations/20261203162809_stock_snapshot_system_qty.sql'));
  } catch (error) {
    await db.close();
    throw error;
  }
  await db.exec("set role authenticated; set test.role = 'staff'");
  return db;
}
const payload = (id, item) => JSON.stringify({id, items: [item]});
const run = (db, p, key) => db.query('select public.create_stock_snapshot($1::jsonb, $2) as result', [p, key]);

test('stores historical system qty and preserves it on idempotent retry', async t => {
  const db = await setup(); t.after(() => db.close());
  await run(db, payload('s', {id:'i', product_id:1, qty:6, system_qty:9}), 'key');
  await run(db, payload('s', {id:'i', product_id:1, qty:6, system_qty:20}), 'key');
  await db.exec('reset role');
  const r = await db.query("select qty, system_qty from public.stock_snapshot_items where id='i'");
  assert.deepEqual(r.rows, [{qty:6, system_qty:9}]);
});

test('legacy clients can save without system qty', async t => {
  const db = await setup(); t.after(() => db.close());
  await run(db, payload('legacy', {id:'i', product_id:1, qty:4}), 'legacy-key');
  await db.exec('reset role');
  assert.equal((await db.query("select system_qty from public.stock_snapshot_items where id='i'")).rows[0].system_qty, null);
});

test('invalid system qty rolls back the entire snapshot', async t => {
  const db = await setup(); t.after(() => db.close());
  await assert.rejects(run(db, payload('bad', {id:'i', product_id:1, qty:4, system_qty:-1}), 'bad-key'));
  await db.exec('reset role');
  assert.equal((await db.query("select count(*)::int as n from public.stock_snapshots where id='bad'")).rows[0].n, 0);
});

test('inactive role and direct legacy RPC are blocked', async t => {
  const db = await setup(); t.after(() => db.close());
  await db.exec("set test.role = 'inactive'");
  await assert.rejects(run(db, payload('bad', {id:'i', product_id:1, qty:4}), 'bad-key'), /not_authorized/);
  await assert.rejects(db.query("select public.create_stock_snapshot_without_system_qty('{}'::jsonb, 'key')"), /permission denied/);
});

test('migration refuses an unexpected production function', async () => {
  await assert.rejects(setup(async db => {
    await db.exec("create or replace function public.create_stock_snapshot(p_snapshot jsonb, p_idempotency_key text) returns jsonb language sql as $$select '{}'::jsonb$$");
  }), /Unexpected create_stock_snapshot definition/);
});
