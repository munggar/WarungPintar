function apiBase(invoice) {
  return invoice.environment === 'production' ? 'https://api.midtrans.com' : 'https://api.sandbox.midtrans.com';
}

// Verify Core API read access without creating a charge during setup.
export async function checkMerchantAccess(environment, serverKey) {
  const response = await fetch(apiBase({ environment }) + '/v2/wp-setup-' + crypto.randomUUID() + '/status', {
    headers: { Authorization: 'Basic ' + btoa(serverKey + ':'), Accept: 'application/json' },
    redirect: 'error', signal: AbortSignal.timeout(8000),
  });
  const data = await response.json();
  if ([401, 403].includes(response.status) || ['401', '403'].includes(String(data.status_code))) return false;
  if (String(data.status_code) === '404' && (response.ok || response.status === 404)) return true;
  throw new Error('Midtrans belum dapat memeriksa koneksi.');
}

export function providerUpdate(invoice, data) {
  if (data.order_id !== invoice.order_id || data.currency !== 'IDR' ||
      data.payment_type !== 'qris' || !/^\d+(?:\.0+)?$/.test(String(data.gross_amount)) ||
      Number(data.gross_amount) !== invoice.amount || !data.transaction_id ||
      (invoice.transaction_id && invoice.transaction_id !== data.transaction_id)) {
    throw new Error('Identitas transaksi Midtrans tidak sesuai.');
  }
  const update = { transaction_id: data.transaction_id, checked_at: new Date().toISOString() };
  if (data.transaction_status === 'pending') {
    const action = data.actions?.find(item => item.name === 'generate-qr-code' && item.method === 'GET');
    if (action) {
      const url = new URL(action.url);
      if (url.origin !== apiBase(invoice) || !/^\/v[24]\/qris\/[\w-]+\/qr-code$/.test(url.pathname)) {
        throw new Error('Alamat QR Midtrans tidak valid.');
      }
      update.qr_path = url.pathname;
    }
    return update;
  }
  if (data.transaction_status === 'settlement' && String(data.status_code) === '200' &&
      (!data.fraud_status || data.fraud_status === 'accept')) {
    update.state = 'paid';
  } else if (['expire', 'deny', 'cancel', 'failure'].includes(data.transaction_status)) {
    update.state = 'closed';
  } else {
    throw new Error('Status pembayaran belum dapat diverifikasi.');
  }
  const time = data.settlement_time && Date.parse(data.settlement_time.replace(' ', 'T') + '+07:00');
  update.resolved_at = new Date(time || Date.now()).toISOString();
  update.qr_path = null;
  return update;
}

export async function validNotification(payload, secret) {
  if (typeof payload.signature_key !== 'string' || !/^[a-f\d]{128}$/i.test(payload.signature_key)) return false;
  const signed = payload.order_id + payload.status_code + payload.gross_amount + secret;
  const digest = await crypto.subtle.digest('SHA-512', new TextEncoder().encode(signed));
  return Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('') === payload.signature_key.toLowerCase();
}

export async function readProvider(invoice, key, create = false, notificationUrl) {
  const base = apiBase(invoice);
  const headers = { Authorization: 'Basic ' + btoa(key + ':'), Accept: 'application/json' };
  const path = create ? '/v2/charge' : '/v2/' + invoice.order_id + '/status';
  if (create) {
    headers['Idempotency-Key'] = invoice.order_id;
    if (notificationUrl) headers['X-Append-Notification'] = notificationUrl;
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(base + path, {
    method: create ? 'POST' : 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(9000),
    body: create ? JSON.stringify({ payment_type: 'qris', transaction_details: {
      order_id: invoice.order_id, gross_amount: invoice.amount,
    } }) : undefined,
  });
  const data = await response.json();
  if (create && String(data.status_code) === '406') return readProvider(invoice, key);
  if (!response.ok) throw new Error('Layanan Midtrans belum tersedia.');
  return providerUpdate(invoice, data);
}

export async function invoiceImage(invoice) {
  const path = invoice.qr_path || '/v2/qris/' + encodeURIComponent(invoice.transaction_id) + '/qr-code';
  const result = await fetch(apiBase(invoice) + path, { redirect: 'error', signal: AbortSignal.timeout(6000) });
  if (!result.ok || !result.headers.get('content-type')?.startsWith('image/png')) throw new Error('Gambar QR belum tersedia.');
  const bytes = new Uint8Array(await result.arrayBuffer());
  if (!bytes.length || bytes.length > 512 * 1024) throw new Error('Gambar QR tidak valid.');
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return 'data:image/png;base64,' + btoa(binary);
}
