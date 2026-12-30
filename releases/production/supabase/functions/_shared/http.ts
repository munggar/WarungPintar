export function guardRequest(request: Request) {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Headers': 'authorization, apikey, content-type, x-client-info',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Cache-Control': 'no-store',
    'Vary': 'Origin',
  };
  let allowedOrigin = '';
  try { allowedOrigin = new URL(Deno.env.get('APP_URL') || 'https://warungpintar-jjd1.onrender.com').origin; }
  catch { return { headers, response: Response.json({ error: 'Konfigurasi origin tidak valid.' }, { status: 503, headers }) }; }
  const origin = request.headers.get('Origin');
  if (origin && origin !== allowedOrigin) {
    return { headers, response: Response.json({ error: 'Origin tidak diizinkan.' }, { status: 403, headers }) };
  }
  if (origin) headers['Access-Control-Allow-Origin'] = origin;
  if (request.method === 'OPTIONS') return { headers, response: new Response(null, { status: 204, headers }) };
  if (request.method !== 'POST') return { headers, response: Response.json({ error: 'Method not allowed.' }, { status: 405, headers }) };
  return { headers, response: null };
}

export async function readPayload(request: Request) {
  if (!request.headers.get('content-type')?.toLowerCase().includes('application/json')) throw new Error('invalid_payload');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('invalid_payload');
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > 8192) { await reader.cancel(); throw new Error('invalid_payload'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  const payload = JSON.parse(new TextDecoder().decode(bytes));
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new Error('invalid_payload');
  return payload;
}
