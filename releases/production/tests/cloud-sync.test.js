import { test } from 'node:test';
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import * as db from '../js/db.js';
import * as cloud from '../js/cloud-sync.js';
import { createVaultKey, makePasswordEnvelope, makeRecoveryEnvelope, encryptJson } from '../js/crypto.js';
import { PROJECT_REF } from '../js/config.js';

const storage = new Map();
globalThis.localStorage = { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: (key) => storage.delete(key) };
Object.defineProperty(globalThis, 'navigator', { value: { onLine: true }, configurable: true });
const userId = 'fixture-owner';
const storeId = 'fixture-store';
let cloudRow;
let passwordEnvelope;
let onPatch = async () => {};
globalThis.fetch = async (url, options) => {
  if (url.endsWith('/auth/v1/user')) return Response.json({ id: userId, email: 'fixture@example.test' });
  if (url.includes('/rest/v1/store_members?')) return Response.json([{ store_id: storeId, role: 'owner' }]);
  if (url.includes('/rest/v1/stores?')) return Response.json([{ id: storeId, name: 'Fixture Store' }]);
  if (url.includes('/rest/v1/key_envelopes?')) return Response.json([{ password_salt: passwordEnvelope.salt, password_iv: passwordEnvelope.iv, password_wrapped_key: passwordEnvelope.wrapped }]);
  if (url.includes('/rest/v1/store_data?')) {
    if (options.method === 'PATCH') {
      await onPatch();
      cloudRow = { ...cloudRow, ...JSON.parse(options.body) };
    }
    return Response.json([cloudRow]);
  }
  throw new Error(`Unexpected API request: ${url}`);
};

test('settings-only dirty state is preserved at login; edits during conflict upload stay dirty', async () => {
  const key = await createVaultKey();
  passwordEnvelope = await makePasswordEnvelope(key, 'fixture-password');
  const recovery = await makeRecoveryEnvelope(key, 'fixture-recovery');
  await db.configureVault(key, storeId, { startEmpty: true });
  const empty = db.vaultSnapshot().data;
  cloudRow = { store_id: storeId, revision: 1, ...await encryptJson(key, empty), recovery_salt: recovery.salt, recovery_iv: recovery.iv, recovery_wrapped_key: recovery.wrapped };
  await db.put('settings', { key: 'toko', value: 'Local unsynced name' });
  const connected = await cloud.connect('fixture-password');
  assert.equal(connected.conflict, true);
  assert.equal((await db.all('settings'))[0].value, 'Local unsynced name');
  await cloud.resolveInitialConflict('local', connected.remoteData, connected.remoteRevision);
  assert.equal(db.vaultSnapshot().dirty, false);
  await db.put('customers', { id: 'first', nama: 'First edit' });
  cloudRow.revision++;
  const conflict = await cloud.syncNow();
  assert.equal(conflict.conflict, true);
  onPatch = async () => { await db.put('customers', { id: 'second', nama: 'Edit while uploading' }); };
  await cloud.resolveSyncConflict('local');
  assert.equal(db.vaultSnapshot().dirty, true);
  assert.equal((await db.all('customers')).length, 2);
  assert.ok(storage.has(`warungpintar:${PROJECT_REF}:offline-account`));
  assert.equal(storage.has('warungpintar:offline-account'), false);
});
