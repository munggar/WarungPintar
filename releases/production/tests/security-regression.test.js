import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import * as db from '../js/db.js';
import { createVaultKey } from '../js/crypto.js';
import { PROJECT_REF } from '../js/config.js';
import * as api from '../js/supabase.js';
import { velocity, slowMoving } from '../js/logic.js';

const storage = new Map();
globalThis.localStorage = {
  getItem: (key) => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: (key) => storage.delete(key),
};
globalThis.location = { origin: 'https://warungpintar-jjd1.onrender.com', pathname: '/', hash: '', search: '' };
const sessionKey = `warungpintar:${PROJECT_REF}:supabase-session`;

test('old project sessions are never sent to the new project', async () => {
  storage.clear(); api.clearSession();
  storage.set('warungpintar:supabase-session', JSON.stringify({ access_token: 'old-project-token' }));
  globalThis.fetch = async (url, options) => {
    assert.match(url, /^https:\/\/vlfnwihjduzbfugyemjx\.supabase\.co\//);
    assert.equal(options.headers.has('Authorization'), false);
    assert.match(options.headers.get('apikey'), /^sb_publishable_/);
    return Response.json({ id: 'user' });
  };
  await api.getUser();
});

test('parallel expired requests refresh once and logout cannot resurrect the session', async () => {
  storage.set(sessionKey, JSON.stringify({ access_token: 'expired', refresh_token: 'refresh' }));
  let refreshCount = 0;
  globalThis.fetch = async (url, options) => {
    if (url.includes('grant_type=refresh_token')) {
      refreshCount++;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return Response.json({ access_token: 'valid', refresh_token: 'new-refresh' });
    }
    return options.headers.get('Authorization') === 'Bearer valid'
      ? Response.json({ id: 'user' }) : Response.json({ message: 'expired' }, { status: 401 });
  };
  await Promise.all([api.getUser(), api.getUser(), api.getUser()]);
  assert.equal(refreshCount, 1);
  const pending = api.refreshSession();
  api.clearSession();
  await assert.rejects(pending, /ditutup/);
  assert.equal(storage.has(sessionKey), false);
});

test('signup and recovery use Auth email flows without shared recovery keys', async () => {
  storage.clear(); api.clearSession();
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, body: JSON.parse(options.body) }); return Response.json({}); };
  await api.register('owner@example.test', 'example-password', 'My Store');
  await api.resetPassword('owner@example.test', 'SHARED-KEY-MUST-NOT-BE-SENT', 'new-password');
  assert.match(calls[0].url, /\/auth\/v1\/signup\?/);
  assert.deepEqual(calls[0].body.data, { store_name: 'My Store' });
  assert.match(calls[1].url, /\/auth\/v1\/recover\?/);
  assert.deepEqual(calls[1].body, { email: 'owner@example.test' });
});

test('private QRIS downloads use the authenticated Storage route and treat missing images as unset', async () => {
  storage.set(sessionKey, JSON.stringify({ access_token: 'fixture-token' }));
  globalThis.fetch = async (url, options) => {
    assert.match(url, /\/storage\/v1\/object\/authenticated\/store-qris\/fixture-store\/qris-image$/);
    assert.equal(options.headers.get('Authorization'), 'Bearer fixture-token');
    return Response.json({ message: 'Object not found' }, { status: 404 });
  };
  assert.equal(await api.downloadStoreQris('fixture-store'), null);
  api.clearSession();
});

test('malformed backups and unsafe numeric markup do not replace existing data', async () => {
  const key = await createVaultKey();
  await db.configureVault(key, 'validation-test', { startEmpty: true });
  await db.put('products', { id: 'p1', nama: 'original', stok: 4 });
  const backup = await db.exportAll();
  await assert.rejects(db.importAll({ app: 'WarungPintar' }), /tidak valid/);
  const malicious = structuredClone(backup);
  malicious.products[0].stok = '<invalid-stock>';
  await assert.rejects(db.importAll(malicious), /angka tidak valid/);
  const duplicate = structuredClone(backup);
  duplicate.products.push(duplicate.products[0]);
  await assert.rejects(db.importAll(duplicate), /duplikat/);
  assert.equal((await db.all('products'))[0].nama, 'original');
});

test('remote snapshot cannot overwrite a local write made while downloading', async () => {
  const snapshot = db.vaultSnapshot();
  await db.put('customers', { id: 'customer-new', nama: 'Keep me' });
  await assert.rejects(db.replaceVaultData(snapshot.data, { expectedGeneration: snapshot.generation }), /berubah/);
  assert.equal((await db.all('customers'))[0].nama, 'Keep me');
  assert.equal(db.vaultSnapshot().dirty, true);
});

test('failed persistence rolls back in-memory mutations as well as disk state', async () => {
  const before = db.vaultSnapshot();
  const database = await db.open();
  const original = database.transaction;
  database.transaction = () => { throw new Error('Simulated quota failure'); };
  try { await assert.rejects(db.put('products', { id: 'lost', stok: 3 }), /quota/); }
  finally { database.transaction = original; }
  assert.deepEqual(db.vaultSnapshot(), before);
  await db.put('products', { id: 'next', stok: 1 });
  assert.equal((await db.all('products')).some((row) => row.id === 'next'), true);
});

test('wrong store key leaves the previous active vault intact', async () => {
  const before = db.vaultSnapshot();
  await assert.rejects(db.configureVault(await createVaultKey(), 'validation-test'));
  assert.deepEqual(db.vaultSnapshot(), before);
});

test('pending and canceled QRIS do not distort stock velocity or slow movers', () => {
  const now = new Date('2026-12-30T12:00:00Z');
  const sales = ['menunggu_konfirmasi', 'dibatalkan'].map((statusPembayaran) => ({ statusPembayaran, waktu: now.toISOString(), items: [{ productId: 'p', qty: 10 }] }));
  assert.equal(velocity('p', sales, now), 0);
  assert.equal(slowMoving([{ id: 'p', stok: 5, createdAt: '2026-01-01' }], sales, now).length, 1);
});

test('concurrent QRIS cancellation returns stock exactly once', async () => {
  await db.put('products', { id: 'qris-product', stok: 3 });
  await db.put('sales', { id: 'qris-sale', metode: 'qris', statusPembayaran: 'menunggu_konfirmasi', items: [{ productId: 'qris-product', qty: 2 }] });
  const results = await Promise.allSettled([
    db.transitionQrisSale('qris-sale', 'dibatalkan'),
    db.transitionQrisSale('qris-sale', 'dibatalkan'),
    db.transitionQrisSale('qris-sale', 'berhasil'),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal((await db.all('products')).find((row) => row.id === 'qris-product').stok, 5);
  assert.equal((await db.all('sales')).find((row) => row.id === 'qris-sale').statusPembayaran, 'dibatalkan');
});
