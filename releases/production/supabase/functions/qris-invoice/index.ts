import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.121.0';
import { guardRequest, readPayload } from '../_shared/http.ts';
import { invoiceImage, readProvider, validNotification } from './midtrans.js';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
const url = Deno.env.get('SUPABASE_URL')!;
const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });
const invoices = () => admin.from('qris_invoices');

function merchant(storeId: string) {
  const config = JSON.parse(Deno.env.get('QRIS_MERCHANTS_JSON') || '{}')[storeId];
  if (!config?.serverKey || !['production', 'sandbox'].includes(config.environment)) return null;
  if (url.includes('vlfnwihjduzbfugyemjx') && config.environment !== 'production') return null;
  return config;
}

Deno.serve(async request => {
  const { headers, response } = guardRequest(request);
  if (response) return response;
  const reply = (data: object, status = 200) => Response.json(data, { headers, status });
  let payload;
  try { payload = await readPayload(request); }
  catch { return reply({ error: 'Permintaan QRIS tidak valid.' }, 400); }
  const notification = new URL(request.url).pathname.endsWith('/notification');
  try {
    let invoice;
    let config;
    if (notification) {
      if (!uuid.test(payload.order_id)) return reply({ ignored: true });
      const lookup = await invoices().select('*').eq('order_id', payload.order_id).maybeSingle().throwOnError();
      invoice = lookup.data;
      if (!invoice) return reply({ ignored: true });
      config = merchant(invoice.store_id);
      if (!config) return reply({ error: 'Merchant belum dikonfigurasi.' }, 503);
      if (!await validNotification(payload, config.signatureSecret || config.serverKey)) {
        return reply({ error: 'Tanda tangan notifikasi tidak valid.' }, 403);
      }
    } else {
      const { action, storeId, saleId, amount } = payload;
      if (!['create', 'status'].includes(action) || !uuid.test(storeId) || !uuid.test(saleId) ||
          !Number.isSafeInteger(amount) || amount <= 0) return reply({ error: 'Tagihan QRIS tidak valid.' }, 400);
      const token = request.headers.get('Authorization')?.match(/^Bearer (.+)$/i)?.[1];
      if (!token) return reply({ error: 'Silakan masuk kembali.' }, 401);
      const { data: { user }, error } = await admin.auth.getUser(token);
      if (error || !user) return reply({ error: 'Sesi login tidak valid.' }, 401);
      const member = await admin.from('store_members').select('role').eq('store_id', storeId)
        .eq('user_id', user.id).maybeSingle().throwOnError();
      if (!member.data) return reply({ error: 'Akses toko ditolak.' }, 403);
      config = merchant(storeId);
      if (!config) return reply({ error: 'QRIS dinamis belum diaktifkan untuk toko ini.' }, 503);
      if (action === 'create') {
        await invoices().upsert({ store_id: storeId, sale_id: saleId, amount, environment: config.environment },
          { onConflict: 'store_id,sale_id', ignoreDuplicates: true }).throwOnError();
      }
      const lookup = await invoices().select('*').eq('store_id', storeId).eq('sale_id', saleId).maybeSingle().throwOnError();
      invoice = lookup.data;
      if (!invoice) return reply({ error: 'Tagihan belum ditemukan.' }, 404);
      if (invoice.amount !== amount) return reply({ error: 'Nominal tagihan berbeda.' }, 409);
    }
    if (config.environment !== invoice.environment) return reply({ error: 'Lingkungan merchant berbeda.' }, 409);
    const needsCheck = notification || !invoice.checked_at || Date.now() - Date.parse(invoice.checked_at) >= 30000;
    if (invoice.state === 'pending' && needsCheck) {
      const create = !notification && payload.action === 'create' && !invoice.transaction_id;
      const update = await readProvider(invoice, config.serverKey, create, url + '/functions/v1/qris-invoice/notification');
      // A webhook and a cashier can observe different statuses at the same time.
      // A terminal state wins, including when an older pending response arrives last.
      const written = await invoices().update(update).eq('order_id', invoice.order_id)
        .eq('state', 'pending').select().maybeSingle().throwOnError();
      invoice = written.data || (await invoices().select('*').eq('order_id', invoice.order_id).single().throwOnError()).data;
    }
    if (notification) return reply({ accepted: true });
    const needsImage = invoice.state === 'pending' && (payload.action === 'create' || payload.image === true);
    if (needsImage && !invoice.transaction_id) return reply({ error: 'Kode QR belum tersedia. Coba lagi.' }, 503);
    return reply({ saleId: invoice.sale_id, amount: invoice.amount, state: invoice.state, resolvedAt: invoice.resolved_at,
      ...(needsImage ? { image: await invoiceImage(invoice) } : {}) });
  } catch {
    return reply({ error: 'Layanan QRIS belum dapat memverifikasi tagihan. Silakan coba kembali.' }, 503);
  }
});
