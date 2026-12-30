const API = 'https://pay.doit.id/v1';

export class DoitError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function doitRequest(
  key: string,
  path: string,
  options: { method?: string; body?: unknown; idempotencyKey?: string; merchantId?: string } = {},
) {
  const headers = new Headers({ Authorization: `Bearer ${key}`, Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');
  if (options.idempotencyKey) headers.set('Idempotency-Key', options.idempotencyKey);
  if (options.merchantId) headers.set('for-sub-merchant', options.merchantId);

  const response = await fetch(API + path, {
    method: options.method || 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    redirect: 'error',
    signal: AbortSignal.timeout(9000),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = result?.error;
    throw new DoitError(
      response.status,
      typeof detail?.code === 'string' ? detail.code : 'request_failed',
      typeof detail?.message === 'string' ? detail.message : 'Layanan doit.id belum dapat memproses permintaan.',
    );
  }
  return result;
}

export async function verifyWebhook(rawBody: string, signature: string | null, secret: string) {
  if (!signature || rawBody.length > 64 * 1024) return false;
  const match = /^t=(\d{10}),v1=([a-f\d]{64})$/i.exec(signature);
  if (!match || Math.abs(Date.now() / 1000 - Number(match[1])) > 300) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(match[1] + '.' + rawBody)));
  const actual = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
  let difference = 0;
  for (let index = 0; index < actual.length; index++) difference |= actual.charCodeAt(index) ^ match[2].toLowerCase().charCodeAt(index);
  return difference === 0;
}
