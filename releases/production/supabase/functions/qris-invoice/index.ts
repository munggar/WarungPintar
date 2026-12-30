import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';
import QRCode from 'npm:qrcode@1.5.4';
import { guardRequest, readPayload } from '../_shared/http.ts';
import { currentVersion, merchantKeys, saveMerchant } from './merchant-store.ts';
import { checkMerchantAccess, invoiceImage, readProvider, validNotification } from './midtrans.js';
import { DoitError, doitRequest, verifyWebhook } from './doit-client.ts';
import {
  createInvoice as createDoitInvoice,
  findInvoiceByPayment,
  findInvoiceByReference,
  getInvoice as getDoitInvoice,
  getMerchant as getDoitMerchant,
  getMerchantForEvent,
  saveMerchant as saveDoitMerchant,
  updateInvoice as updateDoitInvoice,
  updateMerchantStatus,
} from './doit-store.ts';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const invoices = () => admin.from('qris_invoices');

function legacyMerchant(storeId: string) {
  const config = JSON.parse(Deno.env.get('QRIS_MERCHANTS_JSON') || '{}')[storeId];
  if (!config?.serverKey || !['production', 'sandbox'].includes(config.environment)) return null;
  if (url.includes('vlfnwihjduzbfugyemjx') && config.environment !== 'production') return null;
  return config;
}

function invoiceMerchant(invoice: { store_id: string; merchant_version: string | null }) {
  return invoice.merchant_version ? merchantKeys(invoice.store_id, invoice.merchant_version) : legacyMerchant(invoice.store_id);
}

function doitKey() {
  const key = Deno.env.get('DOIT_PLATFORM_TEST_API_KEY') || '';
  if (!key.startsWith('pb_test_')) throw new DoitError(503, 'platform_key_missing', 'Kunci sandbox Platform doit.id belum dipasang di Supabase Edge Function Secrets.');
  return key;
}

function safeDoitUrl(value: unknown, origin: string) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.origin === origin ? parsed.href : null;
  } catch {
    return null;
  }
}

function stateFromPayment(payment: Record<string, unknown>) {
  if (payment.status === 'paid') return 'paid';
  if (payment.status === 'expired') return 'expired';
  if (payment.status === 'pending') return 'pending';
  if (payment.status === 'failed') return 'failed';
  throw new Error('Status pembayaran doit.id tidak dikenali.');
}

function validatePayment(payment: Record<string, unknown>, invoice: Record<string, unknown>) {
  const merchant = payment.sub_merchant as { id?: unknown } | undefined;
  const rail = payment.rail;
  if (typeof payment.id !== 'string' || !payment.id.startsWith('pay_') ||
      (invoice.payment_id && invoice.payment_id !== payment.id) ||
      payment.reference !== invoice.sale_id || Number(payment.amount) !== Number(invoice.amount) ||
      merchant?.id !== invoice.merchant_id ||
      (rail !== 'qris' && !(rail == null && ['pending', 'expired'].includes(String(payment.status))))) {
    throw new Error('Identitas pembayaran doit.id tidak cocok dengan tagihan toko.');
  }
  if (payment.hosted_url != null && !safeDoitUrl(payment.hosted_url, 'https://pay.doit.id')) {
    throw new Error('Tautan pembayaran doit.id tidak valid.');
  }
  if (payment.qr_content != null && (typeof payment.qr_content !== 'string' || payment.qr_content.length > 4096)) {
    throw new Error('Kode QRIS doit.id tidak valid.');
  }
}

function normalizedPaymentUpdate(payment: Record<string, unknown>, previous: Record<string, unknown> | null = null) {
  const state = stateFromPayment(payment);
  const timestamp = state === 'paid' ? payment.paid_at : state === 'expired' || state === 'failed' ? payment.expired_at : null;
  const qrContent = typeof payment.qr_content === 'string' ? payment.qr_content : null;
  return {
    payment_id: payment.id as string,
    state,
    qr_content: qrContent,
    hosted_url: typeof payment.hosted_url === 'string' ? safeDoitUrl(payment.hosted_url, 'https://pay.doit.id') || undefined : undefined,
    qr_created_at: qrContent && (!previous?.qr_content || previous.qr_content !== qrContent || payment.regenerated === true)
      ? new Date().toISOString() : undefined,
    checked_at: new Date().toISOString(),
    resolved_at: typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp)) ? new Date(timestamp).toISOString() : new Date().toISOString(),
  };
}

async function readWebhookBody(request: Request) {
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) throw new Error('invalid_payload');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('invalid_payload');
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 64 * 1024) { await reader.cancel(); throw new Error('invalid_payload'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return new TextDecoder().decode(bytes);
}

async function acceptDoitWebhook(request: Request, reply: (data: object, status?: number) => Response) {
  const rawBody = await readWebhookBody(request);
  const secret = Deno.env.get('DOIT_WEBHOOK_SECRET') || '';
  if (!secret || !await verifyWebhook(rawBody, request.headers.get('PayBridge-Signature'), secret)) {
    return reply({ error: 'Tanda tangan webhook doit.id tidak valid.' }, 403);
  }
  let event: Record<string, unknown>;
  try { event = JSON.parse(rawBody); } catch { return reply({ error: 'Payload webhook tidak valid.' }, 400); }
  if (event.type === 'webhook.test') return reply({ accepted: true });

  const data = event.data && typeof event.data === 'object' ? event.data as Record<string, unknown> : {};
  if (event.type === 'submerchant.updated') {
    const merchantId = typeof data.id === 'string' ? data.id : '';
    const status = typeof data.kyc_status === 'string' ? data.kyc_status : '';
    if (merchantId && status && await getMerchantForEvent(merchantId)) await updateMerchantStatus(merchantId, status);
    return reply({ accepted: true });
  }
  if (!['payment.paid', 'payment.expired'].includes(String(event.type))) return reply({ accepted: true });

  const subMerchant = data.sub_merchant as { id?: unknown } | undefined;
  const merchantId = typeof subMerchant?.id === 'string' ? subMerchant.id : '';
  const paymentId = typeof data.id === 'string' ? data.id : '';
  const reference = typeof data.reference === 'string' ? data.reference : '';
  if (!merchantId || !paymentId) return reply({ accepted: true });
  let invoice = await findInvoiceByPayment(paymentId);
  if (!invoice && uuid.test(reference)) invoice = await findInvoiceByReference(reference, merchantId);
  if (!invoice || invoice.merchant_id !== merchantId || Number(data.amount) !== Number(invoice.amount) ||
      (data.rail !== 'qris' && !(data.rail == null && event.type === 'payment.expired'))) {
    return reply({ accepted: true });
  }
  const state = event.type === 'payment.paid' ? 'paid' : 'expired';
  const rawTime = state === 'paid' ? data.paid_at : data.expired_at;
  const resolvedAt = typeof rawTime === 'string' && Number.isFinite(Date.parse(rawTime)) ? new Date(rawTime).toISOString() : new Date().toISOString();
  await updateDoitInvoice(invoice.store_id, invoice.sale_id, {
    payment_id: paymentId,
    state,
    qr_content: null,
    resolved_at: resolvedAt,
    checked_at: new Date().toISOString(),
  });
  return reply({ accepted: true });
}

async function doitInvoiceResponse(action: string, storeId: string, saleId: string, amount: number, wantsImage: boolean) {
  const key = doitKey();
  const merchant = await getDoitMerchant(storeId, 'sandbox');
  if (!merchant) throw new DoitError(409, 'merchant_not_connected', 'Pemilik toko perlu memulai aktivasi merchant doit.id dari Pengaturan.');
  let invoice = action === 'doit-create-invoice'
    ? await createDoitInvoice(storeId, saleId, merchant.merchant_id, amount, 'sandbox')
    : await getDoitInvoice(storeId, saleId);
  if (!invoice) throw new DoitError(404, 'invoice_not_found', 'Tagihan QRIS doit.id tidak ditemukan.');
  if (invoice.merchant_id !== merchant.merchant_id || invoice.environment !== 'sandbox' || Number(invoice.amount) !== amount) {
    throw new DoitError(409, 'invoice_mismatch', 'Data tagihan QRIS doit.id tidak cocok.');
  }

  const now = Date.now();
  if (!invoice.payment_id && action === 'doit-create-invoice') {
    const payment = await doitRequest(key, '/payments', {
      method: 'POST',
      merchantId: merchant.merchant_id,
      idempotencyKey: `warungpintar-${invoice.id}`,
      body: { amount, rail: 'qris', reference: saleId, expires_in: 3600 },
    });
    validatePayment(payment, invoice);
    invoice = await updateDoitInvoice(storeId, saleId, normalizedPaymentUpdate(payment, invoice));
  }

  const checkedAt = invoice.checked_at ? Date.parse(String(invoice.checked_at)) : 0;
  const qrCreatedAt = invoice.qr_created_at ? Date.parse(String(invoice.qr_created_at)) : 0;
  const shouldReadPayment = Boolean(invoice.payment_id) && invoice.state !== 'paid' &&
    (now - checkedAt >= 30000 || (wantsImage && now - qrCreatedAt >= 9 * 60 * 1000));
  if (shouldReadPayment) {
    const payment = await doitRequest(key, `/payments/${encodeURIComponent(invoice.payment_id)}`, { merchantId: merchant.merchant_id });
    validatePayment(payment, invoice);
    invoice = await updateDoitInvoice(storeId, saleId, normalizedPaymentUpdate(payment, invoice));
  }

  if (wantsImage && invoice.state === 'pending' && invoice.payment_id &&
      (!invoice.qr_content || !invoice.qr_created_at || now - Date.parse(String(invoice.qr_created_at)) >= 9 * 60 * 1000)) {
    const payment = await doitRequest(key, `/payments/${encodeURIComponent(invoice.payment_id)}/regenerate-qr`, {
      method: 'POST', merchantId: merchant.merchant_id,
    });
    validatePayment(payment, invoice);
    invoice = await updateDoitInvoice(storeId, saleId, normalizedPaymentUpdate(payment, invoice));
  }

  const currentState = String(invoice.state);
  const response = {
    provider: 'doit', saleId, amount: Number(invoice.amount), state: currentState,
    resolvedAt: invoice.resolved_at ? new Date(invoice.resolved_at).toISOString() : null,
    hostedUrl: invoice.hosted_url || null,
  };
  if (wantsImage && currentState === 'pending') {
    if (typeof invoice.qr_content !== 'string' || invoice.qr_content.length > 4096) {
      throw new DoitError(503, 'qr_unavailable', 'Kode QR belum tersedia. Buka halaman pembayaran atau coba lagi.');
    }
    return { ...response, image: await QRCode.toDataURL(invoice.qr_content, { type: 'image/png', errorCorrectionLevel: 'M', margin: 2, width: 420 }) };
  }
  return response;
}

Deno.serve(async request => {
  const { headers, response } = guardRequest(request);
  if (response) return response;
  const reply = (data: object, status = 200) => Response.json(data, { headers, status });
  const pathname = new URL(request.url).pathname;
  if (pathname.endsWith('/doit/notification')) {
    try { return await acceptDoitWebhook(request, reply); }
    catch { return reply({ error: 'Webhook doit.id belum dapat diproses.' }, 503); }
  }

  let payload;
  try { payload = await readPayload(request); }
  catch { return reply({ error: 'Permintaan QRIS tidak valid.' }, 400); }
  const notification = pathname.endsWith('/notification');
  try {
    let invoice;
    let config;
    if (notification) {
      if (!uuid.test(payload.order_id)) return reply({ ignored: true });
      const lookup = await invoices().select('*').eq('order_id', payload.order_id).maybeSingle().throwOnError();
      invoice = lookup.data;
      if (!invoice) return reply({ ignored: true });
      config = await invoiceMerchant(invoice);
      if (!config) return reply({ error: 'Merchant belum dikonfigurasi.' }, 503);
      if (!await validNotification(payload, config.signatureSecret || config.serverKey)) {
        return reply({ error: 'Tanda tangan notifikasi tidak valid.' }, 403);
      }
    } else {
      const { action, storeId, saleId, amount } = payload;
      if (!uuid.test(storeId)) return reply({ error: 'Toko tidak valid.' }, 400);
      const token = request.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
      if (!token) return reply({ error: 'Silakan masuk kembali.' }, 401);
      const { data: { user }, error } = await admin.auth.getUser(token);
      if (error || !user) return reply({ error: 'Sesi login tidak valid.' }, 401);
      const member = await admin.from('store_members').select('role').eq('store_id', storeId)
        .eq('user_id', user.id).maybeSingle().throwOnError();
      if (!member.data) return reply({ error: 'Akses toko ditolak.' }, 403);

      if (action === 'doit-status' || action === 'doit-onboard') {
        const existing = await getDoitMerchant(storeId, 'sandbox');
        if (action === 'doit-status') {
          if (existing) {
            const remote = await doitRequest(doitKey(), `/submerchants/${encodeURIComponent(existing.merchant_id)}`);
            const status = typeof remote.kyc_status === 'string' ? remote.kyc_status
              : typeof remote.status === 'string' ? remote.status : existing.kyc_status;
            const onboardingUrl = remote.onboarding_url == null ? existing.onboarding_url
              : safeDoitUrl(remote.onboarding_url, 'https://doit.id');
            if (remote.onboarding_url && !onboardingUrl) throw new Error('Tautan onboarding doit.id tidak valid.');
            await saveDoitMerchant(storeId, 'sandbox', { id: existing.merchant_id, status, onboarding_url: onboardingUrl || undefined });
            const refreshed = await getDoitMerchant(storeId, 'sandbox');
            return reply({ provider: 'doit', environment: 'sandbox',
              merchant: refreshed ? { merchantId: refreshed.merchant_id, status: refreshed.kyc_status, onboardingUrl: refreshed.onboarding_url } : null });
          }
          return reply({ provider: 'doit', environment: 'sandbox',
            merchant: existing ? { merchantId: existing.merchant_id, status: existing.kyc_status, onboardingUrl: existing.onboarding_url } : null });
        }
        if (member.data.role !== 'owner') return reply({ error: 'Hanya pemilik toko yang dapat memulai aktivasi merchant.' }, 403);
        if (existing) return reply({ provider: 'doit', environment: 'sandbox',
          merchant: { merchantId: existing.merchant_id, status: existing.kyc_status, onboardingUrl: existing.onboarding_url } });
        const store = await admin.from('stores').select('name').eq('id', storeId).single().throwOnError();
        const email = String(user.email || '').trim().toLowerCase();
        if (!email) return reply({ error: 'Akun pemilik tidak memiliki alamat email untuk aktivasi merchant.' }, 400);
        const created = await doitRequest(doitKey(), '/submerchants', {
          method: 'POST',
          idempotencyKey: `warungpintar-submerchant-${storeId}`,
          body: { type: 'personal', name: String(store.data.name).slice(0, 120), email,
            profile: { category: 'goods', industry: 'retail', description: 'Toko ritel menggunakan WarungPintar.' } },
        });
        if (typeof created.id !== 'string' || !created.id.startsWith('ten_')) throw new Error('Respons sub-merchant doit.id tidak valid.');
        const onboardingUrl = created.onboarding_url == null ? null : safeDoitUrl(created.onboarding_url, 'https://doit.id');
        if (created.onboarding_url && !onboardingUrl) throw new Error('Tautan onboarding doit.id tidak valid.');
        const saved = await saveDoitMerchant(storeId, 'sandbox', {
          id: created.id,
          status: typeof created.kyc_status === 'string' ? created.kyc_status : typeof created.status === 'string' ? created.status : 'draft',
          onboarding_url: onboardingUrl || undefined,
        });
        return reply({ provider: 'doit', environment: 'sandbox',
          merchant: { merchantId: saved.merchant_id, status: saved.kyc_status, onboardingUrl: saved.onboarding_url } });
      }

      if (['doit-create-invoice', 'doit-payment-status'].includes(action)) {
        if (!uuid.test(saleId) || !Number.isSafeInteger(amount) || amount <= 0) return reply({ error: 'Tagihan QRIS tidak valid.' }, 400);
        if (action === 'doit-payment-status' && payload.image !== undefined && typeof payload.image !== 'boolean') {
          return reply({ error: 'Permintaan gambar QR tidak valid.' }, 400);
        }
        const result = await doitInvoiceResponse(action, storeId, saleId, amount, action === 'doit-create-invoice' || payload.image === true);
        return reply(result);
      }

      if (action === 'merchant-status' || action === 'connect-merchant') {
        if (member.data.role !== 'owner') return reply({ error: 'Hanya pemilik yang dapat mengatur merchant.' }, 403);
        if (action === 'merchant-status') {
          return reply({ configured: Boolean(await currentVersion(storeId) || legacyMerchant(storeId)) });
        }
        const { serverKey, signatureSecret } = payload;
        const isKey = (key: unknown) => typeof key === 'string' && /^[!-~]{8,512}$/.test(key);
        if (!isKey(serverKey) || !isKey(signatureSecret)) return reply({ error: 'Periksa kedua kunci Midtrans.' }, 400);
        const environment = serverKey.startsWith('SB-') ? 'sandbox' : 'production';
        if (environment === 'sandbox' && url.includes('vlfnwihjduzbfugyemjx')) {
          return reply({ error: 'Gunakan kunci Production milik toko.' }, 400);
        }
        if (!await checkMerchantAccess(environment, serverKey)) {
          return reply({ error: 'Midtrans menolak Server Key. Periksa mode dan izin Core API.' }, 422);
        }
        const saved = await saveMerchant(storeId, user.id, { environment, serverKey, signatureSecret });
        return saved ? reply({ configured: true }) : reply({ error: 'Akses pemilik diperlukan.' }, 403);
      }
      if (!['create', 'status'].includes(action) || !uuid.test(saleId) ||
          !Number.isSafeInteger(amount) || amount <= 0) return reply({ error: 'Tagihan QRIS tidak valid.' }, 400);
      if (action === 'create') {
        const version = await currentVersion(storeId);
        config = await invoiceMerchant({ store_id: storeId, merchant_version: version ?? null });
        if (!config) return reply({ error: 'Pemilik toko perlu menghubungkan akun Midtrans di Pengaturan → QRIS dinamis.' }, 409);
        await invoices().upsert({ store_id: storeId, sale_id: saleId, amount, environment: config.environment, merchant_version: version ?? null },
          { onConflict: 'store_id,sale_id', ignoreDuplicates: true }).throwOnError();
      }
      const lookup = await invoices().select('*').eq('store_id', storeId).eq('sale_id', saleId).maybeSingle().throwOnError();
      invoice = lookup.data;
      if (!invoice) return reply({ error: 'Tagihan belum ditemukan.' }, 404);
      config = await invoiceMerchant(invoice);
      if (!config) return reply({ error: 'Koneksi merchant untuk tagihan ini belum tersedia.' }, 503);
      if (invoice.amount !== amount) return reply({ error: 'Nominal tagihan berbeda.' }, 409);
    }
    if (config.environment !== invoice.environment) return reply({ error: 'Lingkungan merchant berbeda.' }, 409);
    const needsCheck = notification || !invoice.checked_at || Date.now() - Date.parse(invoice.checked_at) >= 30000;
    if (invoice.state === 'pending' && needsCheck) {
      const create = !notification && payload.action === 'create' && !invoice.transaction_id;
      const update = await readProvider(invoice, config.serverKey, create, url + '/functions/v1/qris-invoice/notification');
      const written = await invoices().update(update).eq('order_id', invoice.order_id)
        .eq('state', 'pending').select().maybeSingle().throwOnError();
      invoice = written.data || (await invoices().select('*').eq('order_id', invoice.order_id).single().throwOnError()).data;
    }
    if (notification) return reply({ accepted: true });
    const needsImage = invoice.state === 'pending' && (payload.action === 'create' || payload.image === true);
    if (needsImage && !invoice.transaction_id) return reply({ error: 'Kode QR belum tersedia. Coba lagi.' }, 503);
    return reply({ saleId: invoice.sale_id, amount: invoice.amount, state: invoice.state, resolvedAt: invoice.resolved_at,
      ...(needsImage ? { image: await invoiceImage(invoice) } : {}) });
  } catch (error) {
    if (error instanceof DoitError) {
      const message = error.code === 'platform_disabled'
        ? 'Fitur Platform akun doit.id belum diaktifkan. Pengelola platform perlu menyelesaikan aktivasi doit.id.'
        : error.message;
      return reply({ error: message, code: error.code }, error.status >= 400 && error.status < 600 ? error.status : 503);
    }
    return reply({ error: 'Layanan QRIS belum dapat memverifikasi tagihan. Silakan coba kembali.' }, 503);
  }
});
