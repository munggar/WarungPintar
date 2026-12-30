import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import 'fake-indexeddb/auto';
import * as db from '../js/db.js';
import { createVaultKey } from '../js/crypto.js';
import { checkMerchantAccess, invoiceImage, providerUpdate, readProvider, validNotification } from '../supabase/functions/qris-invoice/midtrans.js';

const invoice = { order_id: 'order-123', amount: 97777, environment: 'sandbox' };
const pending = {
  order_id: invoice.order_id, transaction_id: 'transaction-123', currency: 'IDR', gross_amount: '97777.00',
  payment_type: 'qris', transaction_status: 'pending', status_code: '201',
};
const settlement = { ...pending, status_code: '200', transaction_status: 'settlement', fraud_status: 'accept',
  settlement_time: '2026-12-30 13:40:15' };

test('QRIS settlement must match the original invoice and pass the provider checks', () => {
  const paid = providerUpdate(invoice, settlement);
  assert.equal(paid.state, 'paid');
  assert.equal(paid.resolved_at, '2026-12-30T06:40:15.000Z');
  for (const change of [{ gross_amount: '97776.00' }, { order_id: 'other' }, { currency: 'USD' },
    { payment_type: 'card' }, { status_code: '201' }, { fraud_status: 'challenge' }, { transaction_status: 'capture' }]) {
    assert.throws(() => providerUpdate(invoice, { ...settlement, ...change }));
  }
  assert.throws(() => providerUpdate({ ...invoice, transaction_id: 'another' }, settlement));
  assert.equal(providerUpdate(invoice, pending).state, undefined);
  assert.equal(providerUpdate(invoice, { ...pending, transaction_status: 'expire' }).state, 'closed');
});

test('retries charge the same order and serve the provider QR image', async t => {
  const path = '/v2/qris/transaction-123/qr-code';
  const base = 'https://api.sandbox.midtrans.com';
  const seen = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === base + path) return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { 'content-type': 'image/png' } });
    assert.equal(url, base + '/v2/charge');
    assert.equal(options.headers['X-Append-Notification'], 'https://example.org/notification');
    seen.push([options.headers['Idempotency-Key'], JSON.parse(options.body).transaction_details]);
    return Response.json({ ...pending, actions: [{ name: 'generate-qr-code', method: 'GET', url: base + path }] });
  });
  const created = await readProvider(invoice, 'test-key', true, 'https://example.org/notification');
  await readProvider(invoice, 'test-key', true, 'https://example.org/notification');
  assert.deepEqual(seen[0], [invoice.order_id, { order_id: invoice.order_id, gross_amount: invoice.amount }]);
  assert.deepEqual(seen[1], seen[0]);
  assert.equal(created.qr_path, path);
  assert.equal(await invoiceImage({ ...invoice, ...created }), 'data:image/png;base64,iVBORw==');
});

test('notification verification binds the order and amount to the merchant secret', async () => {
  const secret = 'local-fixture';
  const signature_key = createHash('sha512').update(settlement.order_id + settlement.status_code + settlement.gross_amount + secret).digest('hex');
  const payload = { ...settlement, signature_key };
  assert.equal(await validNotification(payload, secret), true);
  assert.equal(await validNotification({ ...payload, gross_amount: '1.00' }, secret), false);
  assert.equal(await validNotification(payload, 'other-store'), false);
});

test('dynamic invoices only update the matching sale and return inventory once on expiry', async () => {
  await db.configureVault(await createVaultKey(), 'qris-tests');
  await db.put('products', { id: 'p', stok: 2 });
  for (const state of ['paid', 'closed']) {
    const sale = { id: state, metode: 'qris', qrisProvider: 'midtrans', statusPembayaran: 'menunggu_konfirmasi',
      items: [{ productId: 'p', qty: 1, hargaJual: invoice.amount }] };
    await db.put('sales', sale);
    const result = { saleId: sale.id, amount: invoice.amount, state, resolvedAt: '2026-12-30T06:40:15.000Z' };
    const status = state === 'paid' ? 'berhasil' : 'dibatalkan';
    await assert.rejects(db.transitionQrisSale(sale.id, status));
    await assert.rejects(db.transitionQrisSale(sale.id, status, 'Midtrans', { ...result, amount: 1 }));
    const attempts = await Promise.allSettled(Array.from({ length: 2 }, () => db.transitionQrisSale(sale.id, status, 'Midtrans', result)));
    assert.equal(attempts.filter(a => a.status === 'fulfilled').length, 1);
    assert.equal((await db.all('products'))[0].stok, state === 'paid' ? 2 : 3);
    assert.equal((await db.all('sales')).find(s => s.id === sale.id).statusPembayaran, status);
  }
});

test('merchant setup checks read access without charging and rejects invalid credentials or outages', async t => {
  let status = 404;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.match(url, /^https:\/\/api\.midtrans\.com\/v2\/wp-setup-[a-f0-9-]+\/status$/);
    assert.equal(options.body, undefined);
    assert.equal(options.headers.Authorization, 'Basic ' + btoa('fixture-key:'));
    return Response.json({ status_code: String(status) }, { status });
  });
  assert.equal(await checkMerchantAccess('production', 'fixture-key'), true);
  status = 401;
  assert.equal(await checkMerchantAccess('production', 'fixture-key'), false);
  status = 503;
  await assert.rejects(checkMerchantAccess('production', 'fixture-key'));
});
