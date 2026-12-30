import { PROJECT_REF, SUPABASE_PUBLISHABLE_KEY, SUPABASE_URL } from './config.js';

const SESSION_KEY = `warungpintar:${PROJECT_REF}:supabase-session`;
const NEW_REGISTRATION_KEY = `warungpintar:${PROJECT_REF}:new-registration-email`;
const BASE_URL = SUPABASE_URL.replace(/\/+$/, '');
let session = null;
let refreshing = null;
let sessionEpoch = 0;

export function translateAuthError(result, status) {
  const code = [result?.code, result?.error_code].filter(Boolean).join(' ').toLowerCase();
  const detail = [result?.msg, result?.message, result?.error_description, result?.error]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const authError = `${code} ${detail}`;

  if (/email.{0,30}rate limit|rate limit.{0,30}email|over_email_send_rate_limit/.test(authError)) {
    return 'Batas pengiriman email tercapai. Tunggu beberapa saat sebelum mencoba lagi.';
  }
  if (/error sending confirmation email|failed to send.{0,30}email|email.{0,30}could not be sent|smtp/.test(authError)) {
    return 'Email konfirmasi gagal dikirim. Periksa konfigurasi SMTP produksi di Supabase pada Authentication > SMTP Settings, lalu coba lagi.';
  }
  if (/email_exists|user_already_exists|user already registered|email already registered/.test(authError)) {
    return 'Email ini sudah terdaftar. Silakan masuk atau gunakan fitur lupa kata sandi.';
  }
  if (/invalid login credentials|invalid_credentials/.test(authError)) {
    return 'Email atau kata sandi tidak sesuai.';
  }
  if (/email_not_confirmed|email not confirmed/.test(authError)) {
    return 'Email belum dikonfirmasi. Periksa kotak masuk email Anda.';
  }
  if (/signup_disabled|signups not allowed/.test(authError)) {
    return 'Pendaftaran akun sedang dinonaktifkan. Hubungi pengelola aplikasi.';
  }
  if (/weak_password|password should be at least|password is too short/.test(authError)) {
    return 'Kata sandi terlalu lemah. Gunakan kata sandi yang lebih kuat.';
  }
  if (/email_address_invalid|invalid email|email address is invalid/.test(authError)) {
    return 'Alamat email tidak valid.';
  }
  if (status === 401) return 'Sesi tidak valid atau telah berakhir. Silakan masuk kembali.';
  return `Permintaan autentikasi gagal (${status}). Periksa informasi akun dan coba lagi.`;
}

function savedSession() {
  try {
    session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
  } catch (error) {
    console.error('Sesi lokal tidak dapat dibaca.', error);
    localStorage.removeItem(SESSION_KEY);
    session = null;
  }
  return session;
}

function saveSession(value) {
  session = value;
  if (value) localStorage.setItem(SESSION_KEY, JSON.stringify(value));
  else localStorage.removeItem(SESSION_KEY);
}

async function request(path, options = {}, retry = true) {
  if (!SUPABASE_PUBLISHABLE_KEY.startsWith('sb_publishable_')) {
    throw new Error('Konfigurasi publishable key Supabase belum valid.');
  }
  const responseType = options.responseType;
  const fetchOptions = { ...options };
  delete fetchOptions.responseType;
  const current = savedSession();
  const headers = new Headers(options.headers || {});
  headers.set('apikey', SUPABASE_PUBLISHABLE_KEY);
  if (current?.access_token) headers.set('Authorization', `Bearer ${current.access_token}`);
  if (options.body && !(options.body instanceof Blob)) headers.set('Content-Type', 'application/json');
  let response;
  try {
    response = await fetch(`${BASE_URL}${path}`, { ...fetchOptions, headers, signal: options.signal || AbortSignal.timeout(20000), cache: 'no-store', credentials: 'omit' });
  } catch (error) {
    if (error?.name === 'TimeoutError') {
      throw new Error('Server tidak merespons tepat waktu. Periksa koneksi internet lalu coba lagi.');
    }
    if (error?.name === 'AbortError') {
      throw new Error('Permintaan ke server dibatalkan. Silakan coba lagi.');
    }
    const isNetworkFailure = error instanceof TypeError
      || /failed to fetch|networkerror|load failed/i.test(error?.message || '');
    if (isNetworkFailure) throw new Error('Tidak dapat terhubung ke server. Periksa koneksi internet lalu coba lagi.');
    throw error;
  }
  if (response.status === 401 && retry && current?.refresh_token && !path.startsWith('/auth/v1/token')) {
    await refreshSession();
    return request(path, options, false);
  }
  const body = responseType === 'blob' && response.ok ? await response.blob() : await response.text();
  let result;
  if (responseType === 'blob' && response.ok) result = body;
  else {
    try { result = body ? JSON.parse(body) : null; } catch { result = body; }
  }
  if (!response.ok) {
    const message = path.startsWith('/auth/v1/')
      ? translateAuthError(result, response.status)
      : result?.code === 'PGRST205'
      ? 'Skema WarungPintar belum tersedia di Supabase. Periksa bagian deployment database di PRODUCTION.md.'
      : path.split('/')[1] === 'functions'
        ? result?.error || `Permintaan ke layanan Supabase gagal (${response.status}).`
        : path.startsWith('/storage/v1/object/authenticated/')
          && response.status === 404
          && /object not found|not found/i.test(result?.message || '')
          ? 'Objek penyimpanan tidak ditemukan.'
        : `Supabase menolak permintaan (${response.status}).`;
    const failure = new Error(message);
    failure.status = response.status;
    throw failure;
  }
  return { result, headers: response.headers };
}

export async function register(email, password, storeName) {
  saveSession(null);
  const { result } = await request(`/auth/v1/signup?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, {
    method: 'POST',
    body: JSON.stringify({
      email,
      password,
      data: { store_name: storeName },
    }),
  }, false);
  localStorage.setItem(NEW_REGISTRATION_KEY, email.trim().toLowerCase());
  if (result?.access_token) saveSession(result);
  return result;
}

export function isNewRegistration(email) {
  return pendingRegistrationEmail() === email.trim().toLowerCase();
}

export function clearNewRegistration(email) {
  if (isNewRegistration(email)) localStorage.removeItem(NEW_REGISTRATION_KEY);
}

export function pendingRegistrationEmail() {
  try {
    return String(localStorage.getItem(NEW_REGISTRATION_KEY) || '').trim().toLowerCase();
  } catch {
    return '';
  }
}

export async function login(email, password) {
  const { result } = await request('/auth/v1/token?grant_type=password', {
    method: 'POST',
    body: JSON.stringify({ email, password }),
  }, false);
  saveSession(result);
  return result;
}

export async function resendConfirmation(email) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  if (!normalizedEmail) throw new Error('Masukkan alamat email akun terlebih dahulu.');
  const redirectTo = location.origin + location.pathname;
  const { result } = await request(`/auth/v1/resend?redirect_to=${encodeURIComponent(redirectTo)}`, {
    method: 'POST',
    body: JSON.stringify({
      type: 'signup',
      email: normalizedEmail,
    }),
  }, false);
  return result;
}

export async function refreshSession() {
  if (refreshing) return refreshing;
  const epoch = sessionEpoch;
  const current = savedSession();
  if (!current?.refresh_token) throw new Error('Sesi berakhir. Silakan masuk kembali.');
  refreshing = (async () => {
    const { result } = await request('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      body: JSON.stringify({ refresh_token: current.refresh_token }),
    }, false);
    if (epoch !== sessionEpoch) throw new Error('Sesi telah ditutup.');
    saveSession({ ...result, invite_flow: current.invite_flow, password_recovery: current.password_recovery });
    return result;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

export async function restoreSession() {
  let current = savedSession();
  const callback = new URLSearchParams(location.hash.replace(/^#/, ''));
  if (callback.has('access_token') && callback.has('refresh_token')) {
    const type = callback.get('type');
    if (type === 'signup') {
      saveSession(null);
      history.replaceState(null, '', location.pathname + location.search);
      return { emailConfirmed: true, email: pendingRegistrationEmail() };
    }
    current = {
      access_token: callback.get('access_token'),
      refresh_token: callback.get('refresh_token'),
      expires_at: Number(callback.get('expires_at')) || undefined,
      invite_flow: type === 'invite',
      password_recovery: type === 'recovery',
    };
    saveSession(current);
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (!current?.access_token) return null;
  if (current.expires_at && current.expires_at < Date.now() / 1000 + 60) {
    await refreshSession();
  }
  return { user: await getUser(), invite: Boolean(current.invite_flow), passwordRecovery: Boolean(current.password_recovery) };
}

export async function getUser() {
  const { result } = await request('/auth/v1/user');
  return result;
}

export async function updatePassword(password) {
  const { result } = await request('/auth/v1/user', {
    method: 'PUT',
    body: JSON.stringify({ password }),
  }, false);
  const current = savedSession();
  if (current) saveSession({ ...current, user: result, invite_flow: false, password_recovery: false });
  return result;
}

export async function resetPassword(email) {
  const { result } = await request(`/auth/v1/recover?redirect_to=${encodeURIComponent(location.origin + location.pathname)}`, {
    method: 'POST',
    body: JSON.stringify({ email }),
  }, false);
  return result;
}

export async function logout() {
  sessionEpoch++;
  try {
    if (savedSession()?.access_token) await request('/auth/v1/logout', { method: 'POST' }, false);
  } finally {
    saveSession(null);
  }
}

export async function select(table, query) {
  const { result } = await request(`/rest/v1/${table}?${query}`);
  return result;
}

export async function insert(table, value) {
  const { result } = await request(`/rest/v1/${table}`, {
    method: 'POST',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(value),
  });
  return result;
}

export async function upsert(table, value, onConflict) {
  const { result } = await request(`/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
    method: 'POST',
    headers: { Prefer: 'resolution=merge-duplicates,return=representation' },
    body: JSON.stringify(value),
  });
  return result;
}

export async function update(table, query, value) {
  const { result } = await request(`/rest/v1/${table}?${query}`, {
    method: 'PATCH',
    headers: { Prefer: 'return=representation' },
    body: JSON.stringify(value),
  });
  return result;
}

export async function downloadStoreQris(storeId) {
  try {
    const { result } = await request(
      `/storage/v1/object/authenticated/store-qris/${encodeURIComponent(storeId)}/qris-image`,
      { responseType: 'blob' },
    );
    return result;
  } catch (error) {
    if (error.status === 404 && /objek penyimpanan tidak ditemukan/i.test(error.message)) return null;
    throw error;
  }
}

export async function deleteStoreQris(storeId) {
  await request('/storage/v1/object/store-qris', {
    method: 'DELETE',
    body: JSON.stringify({ prefixes: [`${storeId}/qris-image`] }),
  });
}

export async function inviteAssistant(email) {
  const { result } = await request('/functions/v1/invite-assistant', {
    method: 'POST',
    body: JSON.stringify({ email }),
  });
  return result;
}

export async function assistantAccess(action, userId) {
  const { result } = await request('/functions/v1/assistant-access', {
    method: 'POST',
    body: JSON.stringify({ action, user_id: userId }),
  });
  return result;
}

export function clearSession() {
  sessionEpoch++;
  saveSession(null);
}

export function getAccessToken() {
  return savedSession()?.access_token || null;
}

export async function qrisInvoice(action, storeId, saleId, amount, image = false) {
  const { result } = await request('/functions/v1/qris-invoice', {
    method: 'POST', body: JSON.stringify({ action, storeId, saleId, amount, image }),
  });
  if (result?.saleId !== saleId || result.amount !== amount || !['pending', 'paid', 'closed'].includes(result.state)) {
    throw new Error('Status tagihan QRIS tidak sesuai.');
  }
  if (result.state === 'pending' && (image || action === 'create') && !/^data:image\/png;base64,[\w+/=]+$/.test(result.image || '')) {
    throw new Error('Kode QR belum tersedia.');
  }
  return result;
}

export async function merchantConnection(storeId, credentials) {
  const { result } = await request('/functions/v1/qris-invoice', {
    method: 'POST',
    body: JSON.stringify(credentials
      ? { action: 'connect-merchant', storeId, serverKey: credentials.serverKey.trim(), signatureSecret: credentials.signatureSecret.trim() }
      : { action: 'merchant-status', storeId }),
  });
  if (typeof result?.configured !== 'boolean' || (credentials && !result.configured)) throw new Error('Koneksi merchant belum tersimpan.');
  return { configured: result.configured };
}

export async function doitMerchant(action, storeId) {
  if (!['doit-status', 'doit-onboard'].includes(action)) throw new Error('Aksi merchant doit.id tidak valid.');
  const { result } = await request('/functions/v1/qris-invoice', {
    method: 'POST',
    body: JSON.stringify({ action, storeId }),
  });
  const merchant = result?.merchant;
  if (result?.provider !== 'doit' || result.environment !== 'sandbox' ||
      (merchant && (typeof merchant.merchantId !== 'string' || typeof merchant.status !== 'string')) ||
      (merchant?.onboardingUrl && !/^https:\/\/doit\.id\//.test(merchant.onboardingUrl))) {
    throw new Error('Status merchant doit.id tidak sesuai.');
  }
  return { environment: result.environment, merchant: merchant || null };
}

export async function doitQrisInvoice(action, storeId, saleId, amount, image = false) {
  const serverAction = action === 'create' ? 'doit-create-invoice' : action === 'status' ? 'doit-payment-status' : '';
  if (!serverAction) throw new Error('Aksi tagihan doit.id tidak valid.');
  const { result } = await request('/functions/v1/qris-invoice', {
    method: 'POST',
    body: JSON.stringify({ action: serverAction, storeId, saleId, amount, image }),
  });
  if (result?.provider !== 'doit' || result.saleId !== saleId || result.amount !== amount ||
      !['pending', 'paid', 'expired', 'failed'].includes(result.state) ||
      (result.hostedUrl && !/^https:\/\/pay\.doit\.id\//.test(result.hostedUrl))) {
    throw new Error('Status tagihan QRIS doit.id tidak sesuai.');
  }
  if (result.state === 'pending' && (image || action === 'create') &&
      !/^data:image\/png;base64,[\w+/=]+$/.test(result.image || '')) {
    throw new Error('Kode QR belum tersedia.');
  }
  return result;
}
