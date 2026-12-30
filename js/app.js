import * as db from './db.js';
import * as L from './logic.js';
import { createXlsx } from './xlsx.js';
import { decryptBackup, encryptBackup } from './crypto.js';
import * as supabase from './supabase.js';
import * as cloud from './cloud-sync.js';
import { bindRupiahInput, formatRupiahInput, parseRupiahInput } from './currency.js';
import { receiptJpeg, receiptPdf, renderReceiptCanvas } from './receipt.js';
import { ENVIRONMENT } from './config.js';

/* ============ Utilitas ============ */
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};
const rp = L.rupiah;
const fmtDate = (d) => new Date(d).toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' });
const fmtTime = (d) => new Date(d).toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit' });
const fmtDateTime = (d) => {
  if (!d || !Number.isFinite(new Date(d).getTime())) return 'Waktu tidak tersedia';
  return `${L.formatWib(d)} WIB`;
};
const pct = (x) => (x * 100).toFixed(1).replace('.', ',') + '%';

let activeLoadingOperations = 0;
function beginLoading(message = 'Memproses permintaan...') {
  activeLoadingOperations += 1;
  const overlay = $('#process-loader');
  const label = $('#process-loader-message');
  if (label) label.textContent = message;
  if (overlay) overlay.hidden = false;
  document.body.setAttribute('aria-busy', 'true');
}
function endLoading() {
  activeLoadingOperations = Math.max(0, activeLoadingOperations - 1);
  if (activeLoadingOperations === 0) {
    const overlay = $('#process-loader');
    if (overlay) overlay.hidden = true;
    document.body.removeAttribute('aria-busy');
  }
}
function withLoading(task, message = 'Memproses permintaan...') {
  beginLoading(message);
  return Promise.resolve().then(task).finally(endLoading);
}

// Pantau juga seluruh request Supabase agar operasi yang tidak berasal dari tombol
// tetap menampilkan preloader global.
window.addEventListener('wp:supabase-start', (event) => {
  beginLoading(event.detail?.message || 'Menghubungkan ke server...');
});
window.addEventListener('wp:supabase-end', endLoading);

const S = {
  products: [], sales: [], purchases: [], expenses: [], customers: [], debts: [], payments: [], withdrawals: [],
  cfg: {}, role: 'owner', account: null, authMode: 'login', authFlow: null, authMessage: '', authEmail: '',
  cart: [], q: '', metode: 'tunai', terima: '', custId: '', jt: '', checkoutInProgress: false,
  processingDebtIds: new Set(),
  smartKasbon: null, smartKasbonLoading: false, smartKasbonMutationInProgress: false, smartKasbonError: '',
  smartKasbonQuote: null, smartKasbonQuoteLoading: false, smartKasbonQuoteRefreshing: false, smartKasbonQuoteError: '',
  qrisPreview: '', qrisFile: null, qrisStorageError: '',
  receipt: null, oneTimeCode: null,
  recentSalesLimit: 20,
  rep: { preset: 'bulan', from: L.ymd(new Date()), to: L.ymd(new Date()) }, showLunas: false,
};
const OWNER = () => S.role === 'owner';

/* Credential autofill is allowed only on the explicit sign-in form. */
const CREDENTIAL_AUTOFILL_FORM = 'form[data-credential-autofill="login"]';
const AUTOFILL_CONTROL_SELECTOR = 'input:not([type="hidden"]), textarea, select';

function isPermittedLoginCredential(field) {
  const form = field.closest(CREDENTIAL_AUTOFILL_FORM);
  if (!form) return false;
  if (field.name === 'email') return field.type === 'email' && field.getAttribute('autocomplete') === 'username';
  if (field.name === 'password') return field.type === 'password' && field.getAttribute('autocomplete') === 'current-password';
  return false;
}

function applyCredentialAutofillPolicy(root = document) {
  const forms = [];
  if (root.nodeType === 1 && root.matches?.('form')) forms.push(root);
  root.querySelectorAll?.('form').forEach((form) => forms.push(form));
  for (const form of forms) {
    form.setAttribute('autocomplete', form.matches(CREDENTIAL_AUTOFILL_FORM) ? 'on' : 'off');
  }

  const fields = [];
  if (root.nodeType === 1 && root.matches?.(AUTOFILL_CONTROL_SELECTOR)) fields.push(root);
  root.querySelectorAll?.(AUTOFILL_CONTROL_SELECTOR).forEach((field) => fields.push(field));

  for (const field of fields) {
    if (isPermittedLoginCredential(field)) continue;

    const type = String(field.type || '').toLowerCase();
    field.setAttribute('autocomplete', type === 'password' ? 'new-password' : 'off');
    field.setAttribute('data-lpignore', 'true');
    field.setAttribute('data-1p-ignore', 'true');
    field.setAttribute('data-bwignore', 'true');

    const credentialLike = type === 'email' || type === 'password'
      || /(?:^|[_-])(?:email|username|user)(?:$|[_-])/i.test(field.name || '');
    if (credentialLike && !field.readOnly && !field.dataset.credentialAutofillGuard) {
      field.readOnly = true;
      field.dataset.credentialAutofillGuard = 'locked';
    }
  }
}

document.addEventListener('focusin', (event) => {
  const field = event.target;
  if (field instanceof HTMLInputElement && field.dataset.credentialAutofillGuard === 'locked') {
    field.readOnly = false;
    field.dataset.credentialAutofillGuard = 'unlocked';
  }
});

applyCredentialAutofillPolicy();
const credentialAutofillObserver = new MutationObserver((records) => {
  for (const record of records) {
    for (const added of record.addedNodes) {
      if (added.nodeType === 1) applyCredentialAutofillPolicy(added);
    }
  }
});
credentialAutofillObserver.observe(document.documentElement, { childList: true, subtree: true });


const ACCOUNT_STATUS_LABELS = {
  online: 'Daring',
  syncing: 'Menyinkronkan',
  offline: 'Offline',
  error: 'Eror',
};
let accountStatusState = navigator.onLine ? 'online' : 'offline';
let accountStatusMessage = navigator.onLine ? 'Koneksi internet tersedia.' : 'Tidak ada koneksi internet.';
let accountStatusDetail = 'Belum ada aktivitas sinkronisasi pada sesi ini.';
let lastSuccessfulSyncAt = null;
let supabaseRequestsInFlight = 0;

function renderAccountStatusPanel() {
  const panel = $('#account-status-panel');
  if (!panel) return;
  const account = S.account;
  const label = ACCOUNT_STATUS_LABELS[accountStatusState] || 'Daring';
  const lastSync = lastSuccessfulSyncAt
    ? new Date(lastSuccessfulSyncAt).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' }) + ' WIB'
    : 'Belum tersinkron pada sesi ini';
  panel.innerHTML = `
    <div class="account-status-panel-head">
      <strong>Status akun dan koneksi</strong>
      <button type="button" class="account-status-panel-close" id="account-status-panel-close" aria-label="Tutup status">×</button>
    </div>
    <div class="account-status-panel-state">
      <span class="account-status-panel-dot" data-state="${accountStatusState}" aria-hidden="true"></span>
      <strong>${esc(label)}</strong>
    </div>
    <p>${esc(accountStatusMessage)}</p>
    <dl>
      <div><dt>Akun</dt><dd>${esc(account?.email || 'Belum masuk')}</dd></div>
      <div><dt>Peran</dt><dd>${esc(account ? (S.role === 'owner' ? 'Owner' : 'Asisten') : '—')}</dd></div>
      <div><dt>Sinkronisasi terakhir</dt><dd>${esc(lastSync)}</dd></div>
      <div><dt>Aktivitas</dt><dd>${esc(accountStatusDetail)}</dd></div>
    </dl>`;
}

function updateAccountStatus(state, message, detail = accountStatusDetail) {
  if (!navigator.onLine && state !== 'error') state = 'offline';
  accountStatusState = state;
  accountStatusMessage = message || ACCOUNT_STATUS_LABELS[state];
  accountStatusDetail = detail || '';
  const button = $('#account-status');
  if (button) {
    button.dataset.state = state;
    button.title = `Status akun: ${ACCOUNT_STATUS_LABELS[state]}. ${accountStatusMessage}`;
    button.setAttribute('aria-label', button.title);
  }
  renderAccountStatusPanel();
}

window.addEventListener('wp:supabase-start', (event) => {
  beginLoading(event.detail?.message || 'Menghubungkan ke server...');
  supabaseRequestsInFlight += 1;
  if (navigator.onLine) updateAccountStatus('syncing', event.detail?.message || 'Menghubungkan ke Supabase.');
});
window.addEventListener('wp:supabase-success', () => {
  if (navigator.onLine && accountStatusState !== 'error' && supabaseRequestsInFlight <= 1) {
    updateAccountStatus('online', 'Koneksi Supabase tersedia.', S.account ? 'Permintaan ke server berhasil.' : 'Server dapat dijangkau; belum ada akun yang masuk.');
  }
});
window.addEventListener('wp:supabase-error', (event) => {
  const message = event.detail?.message || 'Permintaan ke Supabase gagal.';
  if (!navigator.onLine) updateAccountStatus('offline', 'Tidak ada koneksi internet.', message);
  else updateAccountStatus('error', message, event.detail?.code || 'Periksa kembali koneksi dan status akun.');
});
window.addEventListener('wp:supabase-end', () => {
  endLoading();
  supabaseRequestsInFlight = Math.max(0, supabaseRequestsInFlight - 1);
  if (supabaseRequestsInFlight === 0 && accountStatusState === 'syncing' && navigator.onLine) {
    updateAccountStatus('online', 'Koneksi Supabase tersedia.', S.account ? 'Permintaan server selesai.' : 'Server dapat dijangkau; belum ada akun yang masuk.');
  }
});

document.addEventListener('click', (event) => {
  const button = event.target.closest?.('#account-status');
  const panel = $('#account-status-panel');
  if (button && panel) {
    event.preventDefault();
    renderAccountStatusPanel();
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
    return;
  }
  if (event.target.closest?.('#account-status-panel-close')) {
    panel.hidden = true;
    $('#account-status')?.setAttribute('aria-expanded', 'false');
    return;
  }
  if (panel && !panel.hidden && !event.target.closest?.('#account-status-panel')) {
    panel.hidden = true;
    $('#account-status')?.setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    const panel = $('#account-status-panel');
    if (panel && !panel.hidden) {
      panel.hidden = true;
      $('#account-status')?.setAttribute('aria-expanded', 'false');
    }
  }
});
const KATEGORI = ['Sembako', 'Makanan', 'Minuman', 'Rumah Tangga', 'Lainnya'];
const BANKS = [
  { id: 'bri', name: 'Bank BRI', short: 'BRI' },
  { id: 'bca', name: 'Bank BCA', short: 'BCA' },
  { id: 'mandiri', name: 'Bank Mandiri', short: 'MANDIRI' },
  { id: 'bni', name: 'Bank BNI', short: 'BNI' },
  { id: 'btn', name: 'Bank BTN', short: 'BTN' },
  { id: 'bsi', name: 'Bank Syariah Indonesia', short: 'BSI' },
  { id: 'cimb', name: 'CIMB Niaga', short: 'CIMB' },
  { id: 'danamon', name: 'Bank Danamon', short: 'DANAMON' },
  { id: 'permata', name: 'Bank Permata', short: 'PERMATA' },
  { id: 'ocbc', name: 'OCBC', short: 'OCBC' },
  { id: 'maybank', name: 'Maybank', short: 'MAYBANK' },
  { id: 'bjb', name: 'Bank BJB', short: 'BJB' },
  { id: 'jago', name: 'Bank Jago', short: 'JAGO' },
  { id: 'other', name: 'Bank lainnya', short: 'BANK' },
];
const bankName = (id) => BANKS.find((bank) => bank.id === id)?.name || 'Bank lainnya';
function bankLogoHtml(id) {
  const bank = BANKS.find((item) => item.id === id) || BANKS[BANKS.length - 1];
  return `<span class="bank-logo bank-${bank.id}" role="img" aria-label="Logo ${esc(bank.name)}"><b>${esc(bank.short)}</b></span>`;
}
function transferAccountDetails() {
  const account = S.cfg.transferAccount;
  if (!account) {
    return `<p class="muted small">Rekening transfer belum tersedia.</p>${OWNER() ? '<button class="btn small" data-act="transfer-account">Tambahkan rekening</button>' : '<p class="muted small">Hubungi pemilik toko untuk memperoleh informasi rekening.</p>'}`;
  }
  return `<div class="bank-account">${bankLogoHtml(account.bank)}<div class="bank-account-info"><b>${esc(bankName(account.bank))}</b><span>${esc(account.accountNumber)}</span><small>a.n. ${esc(account.accountName)}</small></div></div>
    ${OWNER() ? '<div class="row wrap"><button class="btn small" data-act="transfer-account">Ubah rekening</button><button class="btn small danger" data-act="delete-transfer-account">Hapus rekening</button></div>' : ''}`;
}

async function load() {
  for (const k of ['products', 'sales', 'purchases', 'expenses', 'customers', 'debts', 'payments', 'withdrawals']) S[k] = await db.all(k);
  S.cfg = Object.fromEntries((await db.all('settings')).filter((r) => !['pin', 'role'].includes(r.key)).map((r) => [r.key, r.value]));
  S.role = S.account?.role || 'owner';
}
const setCfg = (key, value) => { S.cfg[key] = value; return db.put('settings', { key, value }); };

let smartKasbonLoadPromise = null;
let smartKasbonLoadContextKey = null;
let smartKasbonLastLoad = 0;
let smartKasbonContextKey = null;
function assertSmartKasbonContext(expected) {
  const current = cloud.currentContext();
  if (!expected || !current || current.storeId !== expected.storeId || current.userId !== expected.userId) {
    throw new Error('Akun atau toko berubah. Ulangi tindakan Smart Kasbon dari akun aktif.');
  }
}

async function smartKasbonBootstrapData(storeId) {
  const loans = await Promise.all(S.debts.map(async (debt) => ({
    id: await L.pseudonymousUuid('loan', debt.id, storeId),
    customer_id: await L.pseudonymousUuid('customer', debt.customerId || `unknown:${debt.id}`, storeId),
    amount: debt.jumlah,
    due_date: L.ymd(debt.jatuhTempo),
    ...((debt.createdAt || S.sales.find((sale) => sale.id === debt.saleId)?.waktu)
      ? { created_at: debt.createdAt || S.sales.find((sale) => sale.id === debt.saleId).waktu }
      : {}),
  })));
  const debtIds = new Set(S.debts.map((debt) => debt.id));
  const payments = await Promise.all(S.payments.map(async (payment) => {
    if (!debtIds.has(payment.debtId)) throw new Error('Riwayat pembayaran kasbon tidak memiliki kasbon terkait.');
    return {
      id: await L.pseudonymousUuid('payment', payment.id, storeId),
      loan_id: await L.pseudonymousUuid('loan', payment.debtId, storeId),
      amount: payment.jumlah,
      paid_at: new Date(payment.waktu).toISOString(),
    };
  }));
  payments.sort((left, right) => left.paid_at.localeCompare(right.paid_at));
  return { loans, payments };
}

async function prepareSmartKasbonBackend(expected) {
  assertSmartKasbonContext(expected);
  if (!navigator.onLine) throw new Error('Smart Kasbon memerlukan koneksi internet.');
  if (expected.role !== 'owner') return;
  if (S.cfg.smartKasbonResetPending) {
    assertSmartKasbonContext(expected);
    await cloud.smartKasbon('clear_history', { reset_policy: true });
    assertSmartKasbonContext(expected);
    await setCfg('smartKasbonResetPending', false);
    await setCfg('smartKasbonClearPending', false);
    await setCfg('smartKasbonBootstrapDone', false);
  } else if (S.cfg.smartKasbonClearPending) {
    assertSmartKasbonContext(expected);
    await cloud.smartKasbon('clear_history');
    assertSmartKasbonContext(expected);
    await setCfg('smartKasbonClearPending', false);
    await setCfg('smartKasbonBootstrapDone', false);
  }
  if (!S.cfg.smartKasbonBootstrapDone) {
    const history = await smartKasbonBootstrapData(expected.storeId);
    const batches = [];
    for (let index = 0; index < history.loans.length; index += 500) {
      batches.push({ loans: history.loans.slice(index, index + 500), payments: [] });
    }
    for (let index = 0; index < history.payments.length; index += 2000) {
      batches.push({ loans: [], payments: history.payments.slice(index, index + 2000) });
    }
    if (!batches.length) batches.push({ loans: [], payments: [] });
    for (let index = 0; index < batches.length; index++) {
      assertSmartKasbonContext(expected);
      await cloud.smartKasbon('bootstrap', {
        snapshot: { ...batches[index], finalize: index === batches.length - 1 },
      });
    }
    assertSmartKasbonContext(expected);
    await setCfg('smartKasbonBootstrapDone', true);
  }
  assertSmartKasbonContext(expected);
  const financialSnapshot = L.smartKasbonFinancialSnapshot(S);
  await cloud.smartKasbon('sync_finance', { financial_snapshot: financialSnapshot });
  smartKasbonFinanceSnapshotKey = `${expected.storeId}:${JSON.stringify(financialSnapshot)}`;
}

let smartKasbonQuotePromise = null;
let smartKasbonQuoteRequestKey = null;
let smartKasbonQuotePollTimer = null;
let smartKasbonFinanceSyncTimer = null;
let smartKasbonFinanceSyncPromise = null;
let smartKasbonFinanceSnapshotKey = '';

function isKasbonQuoteScreenActive() {
  return Boolean(S.account && S.metode === 'kasbon' && S.custId
    && location.hash.replace(/^#\/?/, '') === 'kasir');
}

function syncKasbonQuoteAutoRefresh() {
  if (!isKasbonQuoteScreenActive()) {
    if (smartKasbonQuotePollTimer) clearInterval(smartKasbonQuotePollTimer);
    smartKasbonQuotePollTimer = null;
    return;
  }
  if (smartKasbonQuotePollTimer) return;
  smartKasbonQuotePollTimer = setInterval(() => {
    if (!isKasbonQuoteScreenActive()) {
      syncKasbonQuoteAutoRefresh();
      return;
    }
    if (document.visibilityState !== 'visible' || !navigator.onLine) return;
    void fetchSmartKasbonQuote(S.custId, true, false);
  }, 5000);
}

async function syncSmartKasbonFinanceSnapshot() {
  const expected = cloud.currentContext();
  if (!expected || expected.role !== 'owner' || !navigator.onLine) return false;
  if (smartKasbonFinanceSyncPromise) return smartKasbonFinanceSyncPromise;
  const request = (async () => {
    await load();
    assertSmartKasbonContext(expected);
    const snapshot = L.smartKasbonFinancialSnapshot(S);
    const snapshotKey = `${expected.storeId}:${JSON.stringify(snapshot)}`;
    if (snapshotKey === smartKasbonFinanceSnapshotKey) return false;

    if (S.cfg.smartKasbonBootstrapDone !== true
      || S.cfg.smartKasbonResetPending || S.cfg.smartKasbonClearPending) {
      await prepareSmartKasbonBackend(expected);
    } else {
      await cloud.smartKasbon('sync_finance', { financial_snapshot: snapshot });
      assertSmartKasbonContext(expected);
      smartKasbonFinanceSnapshotKey = snapshotKey;
    }

    if (isKasbonQuoteScreenActive()) void fetchSmartKasbonQuote(S.custId, true, false);
    return true;
  })().finally(() => {
    if (smartKasbonFinanceSyncPromise === request) smartKasbonFinanceSyncPromise = null;
  });
  smartKasbonFinanceSyncPromise = request;
  return request;
}

function scheduleSmartKasbonFinanceSync() {
  const expected = cloud.currentContext();
  if (!expected || expected.role !== 'owner' || !navigator.onLine) return;
  clearTimeout(smartKasbonFinanceSyncTimer);
  smartKasbonFinanceSyncTimer = setTimeout(() => {
    void syncSmartKasbonFinanceSnapshot().catch((error) => {
      console.warn('Smart Kasbon financial snapshot sync failed', error);
    });
  }, 1200);
}

async function fetchSmartKasbonQuote(customerId, force = false, refreshFinance = true) {
  const expected = cloud.currentContext();
  if (!customerId || !expected) {
    S.smartKasbonQuote = null;
    S.smartKasbonQuoteError = '';
    S.smartKasbonQuoteLoading = false;
    S.smartKasbonQuoteRefreshing = false;
    renderCart();
    return null;
  }
  const requestKey = `${expected.userId}:${expected.storeId}:${customerId}`;
  if (!force && S.smartKasbonQuote?.requestKey === requestKey
    && Date.now() - S.smartKasbonQuote.loadedAt < 5000) return S.smartKasbonQuote;
  if (smartKasbonQuotePromise && smartKasbonQuoteRequestKey === requestKey) return smartKasbonQuotePromise;

  const hasCurrentQuote = S.smartKasbonQuote?.requestKey === requestKey;
  S.smartKasbonQuoteError = '';
  S.smartKasbonQuoteLoading = !hasCurrentQuote;
  S.smartKasbonQuoteRefreshing = hasCurrentQuote;
  renderCart();

  const request = (async () => {
    try {
      if (refreshFinance && expected.role === 'owner') {
        await load();
        assertSmartKasbonContext(expected);
        await prepareSmartKasbonBackend(expected);
      } else if (refreshFinance) {
        await prepareSmartKasbonBackend(expected);
      }
      assertSmartKasbonContext(expected);
      const pseudonymousCustomerId = await L.pseudonymousUuid('customer', customerId, expected.storeId);
      const quote = await cloud.smartKasbon(
        'quote',
        { customer_id: pseudonymousCustomerId },
        { silent: !refreshFinance },
      );
      assertSmartKasbonContext(expected);
      if (S.metode === 'kasbon' && S.custId === customerId) {
        S.smartKasbonQuote = { ...quote, customerId, requestKey, loadedAt: Date.now() };
      }
      return quote;
    } catch (error) {
      if (cloud.currentContext()?.storeId === expected.storeId
        && S.metode === 'kasbon' && S.custId === customerId) {
        S.smartKasbonQuoteError = error.message || 'Batas kasbon pelanggan tidak dapat diperiksa.';
      }
      return null;
    } finally {
      if (smartKasbonQuotePromise === request) {
        smartKasbonQuotePromise = null;
        smartKasbonQuoteRequestKey = null;
      }
      if (S.metode === 'kasbon' && S.custId === customerId
        && cloud.currentContext()?.storeId === expected.storeId) {
        S.smartKasbonQuoteLoading = false;
        S.smartKasbonQuoteRefreshing = false;
        renderCart();
      }
    }
  })();
  smartKasbonQuotePromise = request;
  smartKasbonQuoteRequestKey = requestKey;
  return request;
}

function refreshKasbonQuoteOnResume() {
  if (isKasbonQuoteScreenActive() && navigator.onLine && document.visibilityState === 'visible') {
    void fetchSmartKasbonQuote(S.custId, true, true);
  }
}
window.addEventListener('focus', refreshKasbonQuoteOnResume);
window.addEventListener('online', refreshKasbonQuoteOnResume);
document.addEventListener('visibilitychange', refreshKasbonQuoteOnResume);

const SMART_KASBON_DEMO_STORE_NAME = 'DEMO SMART KASBON - SIMULASI';
const SMART_KASBON_DEMO_DATA_VERSION = '20261116-v1';

function createDemoRandom(seed = 20261116) {
  let state = seed >>> 0;
  return () => {
    state += 0x6d2b79f5;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function demoPastDate(random, minimumDays, maximumDays) {
  const days = minimumDays + Math.floor(random() * (maximumDays - minimumDays + 1));
  const date = new Date(Date.now() - days * 86400000);
  date.setHours(8 + Math.floor(random() * 11), Math.floor(random() * 60), 0, 0);
  return date.toISOString();
}

async function seedSmartKasbonDemoVault(expected) {
  assertSmartKasbonContext(expected);
  if (S.cfg.smartKasbonDemoDataVersion === SMART_KASBON_DEMO_DATA_VERSION) return false;

  const data = await db.exportAll();
  const businessStores = ['products', 'sales', 'purchases', 'expenses', 'customers', 'debts', 'payments', 'withdrawals'];
  if (businessStores.some((name) => (data[name] || []).length > 0)) {
    return false;
  }

  const random = createDemoRandom();
  const catalogue = [
    ['Beras Premium 5 kg', 'Sembako', 'karung', 68000, 79000],
    ['Minyak Goreng 1 L', 'Sembako', 'pouch', 15500, 18500],
    ['Gula Pasir 1 kg', 'Sembako', 'kg', 14500, 17000],
    ['Tepung Terigu 1 kg', 'Sembako', 'pack', 10500, 13000],
    ['Telur Ayam 1 kg', 'Sembako', 'kg', 25500, 30000],
    ['Mi Instan Goreng', 'Makanan', 'pcs', 2700, 3500],
    ['Kopi Sachet', 'Minuman', 'sachet', 1200, 1800],
    ['Teh Celup 25 kantong', 'Minuman', 'box', 8500, 11000],
    ['Air Mineral 600 ml', 'Minuman', 'botol', 2500, 4000],
    ['Susu UHT 1 L', 'Minuman', 'kotak', 14500, 17500],
    ['Sabun Cuci 800 g', 'Kebutuhan Rumah', 'pack', 14500, 18000],
    ['Biskuit Keluarga', 'Makanan', 'pack', 9000, 12000],
    ['Kecap Manis 600 ml', 'Bumbu', 'botol', 11500, 14500],
    ['Sarden Kaleng', 'Makanan', 'kaleng', 12500, 16000],
    ['Air Galon Isi Ulang', 'Minuman', 'galon', 6500, 10000],
  ];
  const products = catalogue.map(([nama, kategori, satuan, hargaBeli, hargaJual], index) => ({
    id: uid(),
    createdAt: demoPastDate(random, 68, 78),
    nama,
    kategori,
    hargaBeli,
    hargaJual,
    stok: 30 + Math.floor(random() * 21),
    stokMinimum: 8 + Math.floor(random() * 5),
    satuan,
    barcode: `DEMO-WP-${String(index + 1).padStart(4, '0')}`,
  }));
  const customerNames = [
    'Pelanggan Demo 001', 'Pelanggan Demo 002', 'Pelanggan Demo 003', 'Pelanggan Demo 004',
    'Pelanggan Demo 005', 'Pelanggan Demo 006', 'Pelanggan Demo 007', 'Pelanggan Demo 008',
    'Pelanggan Demo 009', 'Pelanggan Demo 010', 'Pelanggan Demo 011', 'Pelanggan Demo 012',
    'Pelanggan Demo 013', 'Pelanggan Demo 014', 'Pelanggan Demo 015', 'Pelanggan Demo 016',
    'Pelanggan Demo 017', 'Pelanggan Demo 018', 'Pelanggan Demo 019', 'Pelanggan Demo 020',
    'Pelanggan Demo 021', 'Pelanggan Demo 022', 'Pelanggan Demo 023', 'Pelanggan Demo 024',
    'Pelanggan Demo 025',
  ];
  const customers = customerNames.map((nama) => ({ id: uid(), nama, wa: '' }));
  const sold = Array(products.length).fill(0);
  const sales = [];

  for (let transactionIndex = 0; transactionIndex < 120; transactionIndex += 1) {
    const itemCount = 1 + Math.floor(random() * 3);
    const selected = new Set();
    while (selected.size < itemCount) selected.add(Math.floor(random() * products.length));
    const items = [...selected].map((productIndex) => {
      const product = products[productIndex];
      const qty = 1 + Math.floor(random() * 4);
      sold[productIndex] += qty;
      return {
        productId: product.id,
        nama: product.nama,
        qty,
        hargaJual: product.hargaJual,
        hargaBeliSaatItu: product.hargaBeli,
      };
    });
    const customer = customers[Math.floor(random() * customers.length)];
    sales.push({
      id: uid(),
      waktu: demoPastDate(random, 0, 59),
      items,
      metode: random() > 0.45 ? 'tunai' : 'transfer',
      customerId: null,
      customerName: customer.nama,
      namaKasir: 'Demo Kasir',
      statusPembayaran: 'berhasil',
      demoSynthetic: true,
    });
  }
  sales.sort((a, b) => a.waktu.localeCompare(b.waktu));

  const purchases = products.map((product, index) => {
    const qty = sold[index] + product.stok;
    return {
      id: uid(),
      waktu: demoPastDate(random, 65, 72),
      productId: product.id,
      nama: product.nama,
      qty,
      hargaBeli: product.hargaBeli,
      total: qty * product.hargaBeli,
      supplier: 'Distributor Demo',
      demoSynthetic: true,
    };
  });
  const expenseCategories = ['Listrik', 'Transportasi', 'Kemasan', 'Lainnya'];
  const expenses = Array.from({ length: 24 }, () => ({
    id: uid(),
    kategori: expenseCategories[Math.floor(random() * expenseCategories.length)],
    jumlah: [45000, 65000, 85000, 120000, 150000, 175000][Math.floor(random() * 6)],
    waktu: demoPastDate(random, 0, 59),
    catatan: 'Data simulasi demonstrasi',
    demoSynthetic: true,
  }));
  const withdrawals = Array.from({ length: 5 }, () => ({
    id: uid(),
    jumlah: [100000, 150000, 200000, 250000][Math.floor(random() * 4)],
    waktu: demoPastDate(random, 0, 59),
    catatan: 'Simulasi penarikan pribadi',
    demoSynthetic: true,
  }));

  assertSmartKasbonContext(expected);
  data.products = products;
  data.sales = sales;
  data.purchases = purchases;
  data.expenses = expenses;
  data.customers = customers;
  data.withdrawals = withdrawals;
  data.settings = [
    ...(data.settings || []).filter((row) => row.key !== 'smartKasbonDemoDataVersion'),
    { key: 'smartKasbonDemoDataVersion', value: SMART_KASBON_DEMO_DATA_VERSION },
  ];
  await db.importAll(data);
  assertSmartKasbonContext(expected);
  await load();
  return true;
}

function smartKasbonDemoSummary() {
  if (S.smartKasbon?.demo_mode !== true) return '';
  const active = S.smartKasbon?.model?.active_model;
  const metrics = active?.metrics || {};
  const evaluation = metrics.evaluation || {};
  const baseline = metrics.baseline || {};
  const metric = (value, digits = 3) => Number.isFinite(value) ? Number(value).toFixed(digits) : '—';
  const status = active
    ? 'Machine Learning aktif · prediksi advisory'
    : 'Machine Learning belum aktif · Rule-Based digunakan';
  return `<section class="card smart-kasbon-demo-card" aria-label="Status demonstrasi Smart Kasbon">
    <div class="row" style="align-items:center;justify-content:space-between">
      <strong>Smart Kasbon · Demonstrasi</strong>
      <span class="chip warn">DATA SIMULASI</span>
    </div>
    <p><b>${status}</b></p>
    <p class="muted small">Algoritma: Logistic Regression · Sumber: dataset sintetis terisolasi · bukan transaksi pelanggan nyata.</p>
    <div class="grid2">
      <div class="stat"><span>Data training</span><b>${Number(active?.training_count || 0).toLocaleString('id-ID')}</b></div>
      <div class="stat"><span>Data evaluasi</span><b>${Number(active?.evaluation_count || 0).toLocaleString('id-ID')}</b></div>
      <div class="stat"><span>PR-AUC model / baseline</span><b>${metric(evaluation.pr_auc)} / ${metric(baseline.pr_auc)}</b></div>
      <div class="stat"><span>Brier model / baseline</span><b>${metric(evaluation.brier_score)} / ${metric(baseline.brier_score)}</b></div>
    </div>
    <p class="muted small">ECE: ${metric(evaluation.expected_calibration_error)} · Model hanya memberi prediksi risiko; Rule-Based tetap menentukan batas dan persetujuan.</p>
    <div class="row"><a class="btn small" href="#/kasbon">Buka Smart Kasbon</a></div>
  </section>`;
}

async function fetchSmartKasbon(force = false) {
  const expected = cloud.currentContext();
  const storeId = expected?.storeId;
  const contextKey = expected ? `${expected.userId}:${expected.storeId}` : null;
  if (contextKey !== smartKasbonContextKey) {
    smartKasbonContextKey = contextKey;
    smartKasbonLastLoad = 0;
    S.smartKasbon = null;
    S.smartKasbonCustomerNames = {};
  }
  if (smartKasbonLoadPromise && smartKasbonLoadContextKey === contextKey) return smartKasbonLoadPromise;
  if (!force && Date.now() - smartKasbonLastLoad < 60000) return;
  const loadPromise = (async () => {
    await Promise.resolve();
    smartKasbonLastLoad = Date.now();
    S.smartKasbonLoading = true;
    S.smartKasbonError = '';
    try {
      if (!expected || !navigator.onLine) throw new Error('Dashboard Smart Kasbon memerlukan koneksi internet.');
      await prepareSmartKasbonBackend(expected);
      assertSmartKasbonContext(expected);
      let dashboard = await cloud.smartKasbon('dashboard');
      assertSmartKasbonContext(expected);

      if (expected.role === 'owner' && dashboard.demo_mode === true
        && dashboard.model?.status !== 'ML_ACTIVE') {
        await cloud.smartKasbon('setup_demo');
        assertSmartKasbonContext(expected);
        dashboard = await cloud.smartKasbon('dashboard');
        assertSmartKasbonContext(expected);
      }

      // ML berjalan sepenuhnya di backend setelah dataset toko matang.
      // Rule-Based tetap menjadi penentu limit dan persetujuan kasbon.
      if (expected.role === 'owner') {
        const model = dashboard.model || {};
        let modelChanged = false;
        if (model.state === 'shadow'
          && model.metrics?.activation_eligible === true
          && model.active_version !== model.version
          && model.status !== 'ML_ACTIVE') {
          await cloud.smartKasbon('activate_model', { version: model.version });
          modelChanged = true;
        } else if (model.readiness?.eligible === true && model.status === 'ML_READY_TO_TRAIN') {
          const training = await cloud.smartKasbon('evaluate_model');
          if (training.state === 'ML_SHADOW' && training.activation_eligible === true && training.version) {
            await cloud.smartKasbon('activate_model', { version: training.version });
          }
          modelChanged = true;
        }
        if (modelChanged) {
          assertSmartKasbonContext(expected);
          dashboard = await cloud.smartKasbon('dashboard');
          assertSmartKasbonContext(expected);
        }
      }
      S.smartKasbon = dashboard;
      if (dashboard.demo_mode === true && expected.role === 'owner') {
        const seeded = await seedSmartKasbonDemoVault(expected);
        if (seeded) {
          assertSmartKasbonContext(expected);
          render();
        }
      }
    } catch (error) {
      const current = cloud.currentContext();
      if (current?.userId === expected?.userId && current.storeId === storeId) {
        S.smartKasbonError = error.message || 'Gagal memuat Smart Kasbon.';
      }
    } finally {
      const current = cloud.currentContext();
      if (current?.userId === expected?.userId && current.storeId === storeId) {
        S.smartKasbonLoading = false;
        if (location.hash.replace(/^#\/?/, '') === 'kasbon' && S.account) render();
      }
      if (smartKasbonLoadPromise === loadPromise) {
        smartKasbonLoadPromise = null;
        smartKasbonLoadContextKey = null;
      }
    }
  })();
  smartKasbonLoadPromise = loadPromise;
  smartKasbonLoadContextKey = contextKey;
  return smartKasbonLoadPromise;
}

function mKasbon() {
  if (!S.smartKasbonLoading && Date.now() - smartKasbonLastLoad >= 60000) {
    void withLoading(() => fetchSmartKasbon(), 'Menghitung batas kasbon toko...')
      .catch((error) => { console.error('Smart Kasbon background processing failed', error); });
  }
}

async function authorizeSmartKasbonLoan(debt, expected) {
  await prepareSmartKasbonBackend(expected);
  assertSmartKasbonContext(expected);
  const loanId = await L.pseudonymousUuid('loan', debt.id, expected.storeId);
  const customerId = await L.pseudonymousUuid('customer', debt.customerId, expected.storeId);
  assertSmartKasbonContext(expected);
  const payload = {
    loan: {
      id: loanId,
      customer_id: customerId,
      amount: debt.jumlah,
      due_date: L.ymd(debt.jatuhTempo),
    },
  };
  const decision = await smartKasbonMutationWithRetry(
    'issue', payload, 'void_loan', { loan_id: loanId }, expected,
  );
  if (!decision?.approved) {
    const reasons = Array.isArray(decision?.reasons) ? decision.reasons.join(' ') : '';
    throw new Error(reasons || 'Kasbon ditolak oleh kebijakan Smart Kasbon.');
  }
  const prediction = decision.model_prediction;
  if (prediction?.state === 'predicted') {
    const outcome = prediction.prediction === 'on_time' ? 'indikasi risiko rendah'
      : prediction.prediction === 'at_risk' ? 'indikasi risiko tinggi'
        : 'indikasi belum dapat disimpulkan';
    toast(prediction.method === 'machine_learning'
      ? `Metode prediksi: Machine Learning · ${outcome} · model ${prediction.model_version}. Probabilitas ${pct(prediction.probability)}; advisory, bukan jaminan.`
      : `Metode prediksi: Rule-Based · ${outcome}. ${prediction.explanation || prediction.reason} Rekomendasi advisory, bukan jaminan.`);
  }
  return loanId;
}

async function smartKasbonMutationWithRetry(action, payload, undoAction, undoPayload, expected) {
  const send = () => {
    assertSmartKasbonContext(expected);
    return cloud.smartKasbon(action, payload);
  };
  try {
    const result = await send();
    assertSmartKasbonContext(expected);
    return result;
  } catch (error) {
    if (!/tidak dapat terhubung ke server|network|failed to fetch/i.test(error.message || '')) throw error;
    try {
      const result = await send();
      assertSmartKasbonContext(expected);
      return result;
    } catch (retryError) {
      try {
        assertSmartKasbonContext(expected);
        await cloud.smartKasbon(undoAction, undoPayload);
      } catch (compensationError) {
        throw new Error(`Status ${action === 'issue' ? 'kasbon' : 'pembayaran'} belum dapat dipastikan dan pembatalan otomatis gagal. Jangan ulangi transaksi sebelum memeriksa dashboard Smart Kasbon. Detail: ${compensationError.message}`);
      }
      throw new Error(`Permintaan ${action === 'issue' ? 'kasbon' : 'pembayaran'} gagal dan perubahan server yang mungkin sudah tersimpan telah dibatalkan. ${retryError.message}`);
    }
  }
}

async function saveLocalWithLoanCompensation(debt, saveLocal) {
  if (S.smartKasbonMutationInProgress || S.processingDebtIds.size) {
    throw new Error('Transaksi Smart Kasbon lain sedang diproses.');
  }
  const expected = cloud.currentContext();
  S.smartKasbonMutationInProgress = true;
  try {
    const loanId = await authorizeSmartKasbonLoan(debt, expected);
    try {
      await saveLocal();
    } catch (error) {
      try {
        assertSmartKasbonContext(expected);
        await cloud.smartKasbon('void_loan', { loan_id: loanId });
      } catch (compensationError) {
        throw new Error(`Kasbon tercatat di server, tetapi penyimpanan lokal gagal dan pembatalan otomatis juga gagal. Hubungi pemilik toko sebelum mencoba ulang. Detail: ${compensationError.message}`);
      }
      throw error;
    }
  } finally {
    S.smartKasbonMutationInProgress = false;
  }
}
async function setCfgMany(values) {
  Object.assign(S.cfg, values);
  await db.atomic(['settings'], (store) => {
    for (const [key, value] of Object.entries(values)) store('settings').put({ key, value });
  });
}

function renderAuth(message = S.authMessage) {
  S.authMessage = message;
  $('#toko').textContent = 'WarungPintar';
  $('#judul').textContent = S.authMode === 'register' ? 'Pendaftaran pemilik' : S.authMode === 'assistant' ? 'Pendaftaran asisten' : 'Masuk';
  $('#role').textContent = '';
  $('#sync').textContent = '';
  $('#sync').className = '';
  $('#nav').innerHTML = '';
  const assistant = S.authMode === 'assistant';
  const registering = S.authMode === 'register' || assistant;
  const formTitle = assistant ? 'Bergabung sebagai asisten' : registering ? 'Buat akun pemilik' : 'Masuk ke toko';
  const allowCredentialAutofill = S.authMode === 'login' && !S.authFlow;
  const recovery = `<label class="field"><span>Kunci pemulihan (opsional)</span><input name="recovery" autocomplete="off" placeholder="Diperlukan setelah kata sandi diubah atau saat asisten membuka data"><small>Pemilik membagikan kunci pemulihan kepada asisten melalui saluran terpisah yang aman.</small></label>`;
  $('#view').innerHTML = `<section class="card auth-card">
    <h2>${formTitle}</h2>
    <p class="muted">${esc(message || 'Data bisnis dienkripsi sebelum disinkronkan ke server.')}</p>
    <form id="auth-form" autocomplete="${allowCredentialAutofill ? 'on' : 'off'}" data-credential-autofill="${allowCredentialAutofill ? 'login' : 'off'}">
      <label class="field"><span>Email</span><input name="email" type="email" value="${esc(S.authEmail)}" required autocomplete="${allowCredentialAutofill ? 'username' : 'off'}"></label>
      ${S.authMode === 'register' ? '<label class="field"><span>Nama toko</span><input name="storeName" required maxlength="120" autocomplete="off"></label>' : ''}
      ${assistant ? `<label class="field"><span>Kode undangan asisten</span><input name="inviteCode" required minlength="16" maxlength="128" pattern="[A-Za-z0-9_-]{16,128}" autocomplete="off" spellcheck="false"><small>Masukkan kode yang diberikan pemilik toko. Kode hanya dapat dipakai sekali.</small></label>` : S.authMode === 'register' ? `<label class="field"><span>Undangan Asisten (opsional)</span><select name="assistantInviteTiming" id="assistant-invite-timing"><option value="later" selected>Nanti saja</option><option value="now">Isi kode undangan sekarang</option></select></label><div id="assistant-invite-code-field" hidden><label class="field"><span>Kode undangan untuk Asisten</span><input name="assistantInviteCode" type="text" minlength="16" maxlength="128" pattern="[A-Za-z0-9_-]{16,128}" placeholder="WARUNG-TEAM-2026-RAHASIA" autocomplete="off" spellcheck="false" disabled><small>Masukkan kode yang akan Anda bagikan kepada Asisten. Minimal 16 karakter, hanya huruf, angka, tanda hubung, atau garis bawah. Kode berlaku tujuh hari dan hanya dapat dipakai sekali.</small></label></div>` : ''}
      <label class="field"><span>Kata sandi</span><input name="password" type="password" required minlength="${registering ? '8' : '6'}" autocomplete="${allowCredentialAutofill ? 'current-password' : 'new-password'}"><small>${registering ? 'Gunakan kata sandi minimal 8 karakter.' : 'Masukkan kata sandi akun Anda.'}</small></label>
      ${registering ? '<label class="field"><span>Ulangi kata sandi</span><input name="confirmPassword" type="password" required minlength="8" autocomplete="new-password"></label>' : ''}
      ${recovery}
      <button class="btn primary big" type="submit">${assistant ? 'Buat akun asisten' : S.authMode === 'register' ? 'Daftar' : 'Masuk'}</button>
      ${cloud.hasOfflineAccount() && S.authMode === 'login' ? '<button class="btn big" type="button" data-act="offline-unlock">Buka data secara offline</button>' : ''}
    </form>
    <div class="row wrap auth-actions">${S.authMode === 'login'
      ? '<button class="btn ghost" data-act="auth-mode" data-mode="register">Daftarkan akun pemilik</button><button class="btn ghost" data-act="auth-mode" data-mode="assistant">Gunakan kode undangan asisten</button><button class="btn ghost" data-act="forgot">Pulihkan dengan kode akun</button>'
      : '<button class="btn ghost" data-act="auth-mode" data-mode="login">Sudah memiliki akun? Masuk</button>'}</div>
    <p class="muted small auth-security">Sesi dan kunci pembuka data disimpan di perangkat ini agar Anda tidak perlu masuk kembali setiap kali membuka aplikasi. Hindari perangkat bersama. Tombol Keluar menghapus sesi tersimpan. Kode pemulihan akun dan kunci pemulihan data adalah dua hal berbeda; simpan keduanya secara aman.</p>
  </section>`;
}

async function showRecoveryCode(code) {
  return new Promise((resolve) => {
    let done = false;
    const dialog = openDialog(`<div class="dlg-body"><h2>Simpan kunci pemulihan</h2><p>Kunci pemulihan diperlukan untuk membuka data terenkripsi setelah kata sandi akun diatur ulang. Simpan di tempat aman dan bagikan hanya kepada asisten yang Anda undang.</p><p class="recovery-code">${esc(code)}</p><div class="row wrap"><button class="btn" data-act="copy-recovery">Salin kunci pemulihan</button><button class="btn" data-act="download-recovery">Unduh kunci pemulihan</button></div><button class="btn primary big" data-act="confirm-recovery">Saya sudah menyimpannya</button></div>`);
    dialog.oncancel = (event) => event.preventDefault();
    dialog.addEventListener('close', () => { if (!done) resolve(false); }, { once: true });
    S.recoveryDialogDone = () => { done = true; resolve(true); };
    S.recoveryCode = code;
  });
}

async function showOneTimeCode({ title, description, code, expiresAt, filename }) {
  return new Promise((resolve) => {
    let done = false;
    const expires = expiresAt ? `<p class="muted small">Berlaku sampai ${esc(fmtDate(expiresAt))}. Kode hanya ditampilkan sekali.</p>` : '';
    const dialog = openDialog(`<div class="dlg-body"><h2>${esc(title)}</h2><p>${esc(description)}</p><p class="recovery-code">${esc(code)}</p>${expires}<div class="row wrap"><button class="btn" data-act="copy-one-time-code">Salin kode</button><button class="btn" data-act="download-one-time-code">Unduh kode</button></div><button class="btn primary big" data-act="confirm-one-time-code">Saya sudah menyimpannya</button></div>`);
    dialog.oncancel = (event) => event.preventDefault();
    dialog.addEventListener('close', () => { if (!done) resolve(false); }, { once: true });
    S.oneTimeCode = { code, filename, title };
    S.oneTimeCodeDone = () => { done = true; resolve(true); };
  });
}

async function issueInitialAccountRecoveryCode() {
  const result = await supabase.issueAccountRecoveryCode();
  await showOneTimeCode({
    title: 'Simpan Account Recovery Code',
    description: 'Gunakan kode ini hanya untuk mengatur ulang kata sandi akun. Kode ditampilkan sekali, tersimpan sebagai hash di server, dan tidak dapat digunakan untuk membuka data toko.',
    code: result.recovery_code,
    expiresAt: result.expires_at,
    filename: 'warungpintar-account-recovery-code.txt',
  });
}

async function chooseDataSource(local, remote) {
  return new Promise((resolve) => {
    const dialog = openDialog(`<div class="dlg-body"><h2>Pilih sumber data</h2><p>Terdapat data pada perangkat ini dan di Supabase. Pilih sumber data yang akan digunakan; data dari sumber lainnya akan diganti.</p><div class="row wrap"><button class="btn primary" data-act="choose-local">Gunakan data perangkat</button><button class="btn" data-act="choose-cloud">Gunakan data server</button></div></div>`);
    dialog.addEventListener('close', () => resolve(null), { once: true });
    S.dataSourceDone = (choice) => { resolve(choice); dialog.close(); };
    S.dataConflict = { local, remote };
  });
}

async function activateAccount(account, { syncRemote = false, rememberDevice = true } = {}) {
  S.account = account;
  S.authMode = 'login';
  S.authFlow = null;
  await load();
  if (syncRemote && navigator.onLine) {
    try {
      await syncQrisCache();
    } catch (error) {
      S.qrisStorageError = error.message;
      console.error('QRIS storage sync failed', error);
    }
  }
  if (!S.cfg.toko || S.cfg.toko !== S.account.storeName) {
    S.cfg.toko = S.account.storeName;
    await db.put('settings', { key: 'toko', value: S.account.storeName });
  }
  db.setMutationListener(() => {
    cloud.scheduleSync();
    scheduleSmartKasbonFinanceSync();
  });
  cloud.onSyncStatus(({ message, state }) => {
    const el = $('#sync');
    if (el && S.account) {
      el.textContent = message;
      el.className = 'chip ' + (state === 'ok' ? 'ok' : state === 'loading' ? 'loading' : 'warn');
    }
    if (state === 'ok') {
      lastSuccessfulSyncAt = Date.now();
      updateAccountStatus('online', 'Akun daring dan data berhasil disinkronkan.', message);
      if (message === 'Tersinkron ke cloud') scheduleSmartKasbonFinanceSync();
    } else if (state === 'loading') {
      updateAccountStatus('syncing', 'Data sedang disinkronkan dengan Supabase.', message);
    } else if (state === 'warn') {
      updateAccountStatus(navigator.onLine ? 'error' : 'offline', message, 'Sinkronisasi memerlukan perhatian.');
    } else if (state === 'error') {
      updateAccountStatus(navigator.onLine ? 'error' : 'offline', message, 'Periksa koneksi atau coba sinkronkan kembali.');
    }
  });
  cloud.onSyncError((error) => {
    updateAccountStatus(navigator.onLine ? 'error' : 'offline', 'Sinkronisasi gagal.', error.message);
    toast('Sinkronisasi tidak berhasil: ' + error.message, 'err');
  });
  cloud.startAutoSync();
  render();
  if (rememberDevice) {
    try {
      await cloud.rememberCurrentDevice();
    } catch (error) {
      console.error('Remembered-device setup failed', error);
      toast('Sesi berhasil dibuka, tetapi fitur buka otomatis tidak dapat diaktifkan pada perangkat ini: ' + error.message, 'err');
    }
  }
  if (syncRemote) {
    cloud.scheduleSync();
    try {
      await cloud.syncNow();
    } catch (error) {
      console.error('Initial cloud sync failed', error);
      toast('Berhasil masuk, tetapi sinkronisasi awal tidak berhasil: ' + error.message, 'err');
    }
  }
  if (account?.storeName === SMART_KASBON_DEMO_STORE_NAME && navigator.onLine) {
    try {
      await withLoading(() => fetchSmartKasbon(true), 'Menyiapkan data usaha dan Machine Learning untuk demonstrasi...');
      await cloud.syncNow();
      render();
    } catch (error) {
      console.error('Smart Kasbon demo preparation failed', error);
      toast('Akun demo berhasil dibuka, tetapi persiapan data demo belum selesai: ' + error.message, 'err');
    }
  }
}

async function completeLogin(password, recoveryCode = '', options = {}) {
  const result = await cloud.connect(password, recoveryCode, options);
  if (result.recoveryCode && !(await showRecoveryCode(result.recoveryCode))) {
    await cloud.disconnect();
    S.authFlow = null;
    return renderAuth('Proses masuk dibatalkan. Silakan masuk kembali dan buat kunci pemulihan baru melalui Pengaturan.');
  }
  if (result.conflict) {
    const choice = await chooseDataSource(result.local.data, result.remoteData);
    if (!choice) {
      await cloud.disconnect();
      return renderAuth('Pilih data dari server atau perangkat untuk melanjutkan.');
    }
    await cloud.resolveInitialConflict(choice, result.remoteData, result.remoteRevision);
  }
  await activateAccount(cloud.currentContext(), { syncRemote: true });
}

async function completeOffline(password, recoveryCode = '') {
  const account = await cloud.unlockOffline(password, recoveryCode);
  await activateAccount(account);
}

async function submitAuth(form) {
  const values = Object.fromEntries(new FormData(form).entries());
  const email = String(values.email || '').trim().toLowerCase();
  S.authEmail = email;
  const password = String(values.password || '');
  const recovery = String(values.recovery || '').trim();
  const registering = S.authMode === 'register' || S.authMode === 'assistant';
  if (registering && password.length < 8) {
    return renderAuth('Kata sandi baru harus terdiri dari minimal 8 karakter.');
  }
  if (S.authMode === 'login' && password.length < 6) return renderAuth('Kata sandi harus terdiri dari minimal 6 karakter.');
  if (registering && password !== values.confirmPassword) {
    return renderAuth('Kata sandi yang dimasukkan belum sama.');
  }
  if (S.authMode === 'register' && values.assistantInviteTiming === 'now'
    && !/^[A-Za-z0-9_-]{16,128}$/.test(String(values.assistantInviteCode || '').trim())) {
    return renderAuth('Kode undangan Asisten harus 16 sampai 128 karakter dan hanya boleh berisi huruf, angka, tanda hubung, atau garis bawah.');
  }
  try {
    if (S.authMode === 'register') {
      const result = await supabase.register(
        email,
        password,
        String(values.storeName || '').trim(),
      );
      if (!result?.access_token || !result?.refresh_token) {
        S.authMode = 'login';
        return renderAuth('Pendaftaran belum memberikan sesi aktif. Coba masuk dengan email dan kata sandi; jika akun belum tersedia, ulangi pendaftaran.');
      }
      let recoveryCodeUnavailable = false;
      try {
        await issueInitialAccountRecoveryCode();
      } catch (error) {
        console.error('Account Recovery Code awal tidak dapat diterbitkan:', error);
        recoveryCodeUnavailable = true;
      }
      await completeLogin(password, recovery, { startEmpty: true });
      if (recoveryCodeUnavailable) toast('Akun berhasil dibuat, tetapi Account Recovery Code belum terbit. Buat kode dari Pengaturan sebelum keluar.', 'err');
      if (values.assistantInviteTiming === 'now' && cloud.currentContext()?.role === 'owner') {
        try {
          const chosenInviteCode = String(values.assistantInviteCode || '').trim().toLowerCase();
          const invite = await cloud.inviteAssistant(chosenInviteCode);
          if (!invite?.invitation_code || String(invite.invitation_code).trim().toLowerCase() !== chosenInviteCode) {
            throw new Error('Layanan undangan belum memakai kode yang Anda masukkan. Perbarui layanan undangan lalu coba lagi, atau buat kode nanti melalui Pengaturan.');
          }
          await showOneTimeCode({
            title: 'Simpan kode undangan asisten',
            description: 'Bagikan kode ini kepada asisten yang akan bergabung. Kode terikat ke toko ini, berlaku tujuh hari, dan hanya dapat digunakan sekali.',
            code: invite.invitation_code,
            expiresAt: invite.expires_at,
            filename: 'warungpintar-kode-undangan-asisten.txt',
          });
        } catch (error) {
          console.error('Pembuatan kode undangan awal gagal:', error);
          toast('Akun Owner berhasil dibuat, tetapi kode undangan Asisten belum terbit. Anda bisa membuatnya nanti melalui Pengaturan → Undang asisten.', 'err');
        }
      }
      return;
    }
    if (S.authMode === 'assistant') {
      const result = await supabase.acceptAssistant(email, password, String(values.inviteCode || '').trim());
      if (!result?.access_token || !result?.refresh_token) {
        S.authMode = 'login';
        return renderAuth('Pendaftaran asisten belum memberikan sesi aktif. Silakan masuk dengan email dan kata sandi.');
      }
      let recoveryCodeUnavailable = false;
      try {
        await issueInitialAccountRecoveryCode();
      } catch (error) {
        console.error('Account Recovery Code awal tidak dapat diterbitkan:', error);
        recoveryCodeUnavailable = true;
      }
      await completeLogin(password, recovery);
      if (recoveryCodeUnavailable) toast('Akun berhasil dibuat, tetapi Account Recovery Code belum terbit. Buat kode dari Pengaturan sebelum keluar.', 'err');
      return;
    }
    await supabase.login(email, password);
    await completeLogin(password, recovery);
  } catch (error) {
    console.error(error);
    if ((S.authMode === 'register' || S.authMode === 'assistant')
      && error instanceof supabase.SupabaseRequestError
      && ['registration_session_unavailable', 'registration_outcome_unknown'].includes(error.code)) {
      S.authMode = 'login';
      return renderAuth('Pendaftaran belum dapat dipastikan. Coba masuk; jika akun belum tersedia, ulangi pendaftaran setelah gangguan teratasi.');
    }
    renderAuth('');
    toast(error.message, 'err');
  }
}

async function beginPasswordReset() {
  const value = await formModal({
    title: 'Pulihkan akun dengan kode',
    note: 'Masukkan Account Recovery Code yang disimpan sebelumnya. Kode ini mengubah kata sandi akun; Kunci Pemulihan Data tetap diperlukan terpisah untuk membuka data toko terenkripsi.',
    fields: [
      { name: 'email', label: 'Email akun', type: 'email', required: true },
      { name: 'recoveryCode', label: 'Account Recovery Code', required: true },
      { name: 'password', label: 'Kata sandi baru', type: 'password', required: true },
      { name: 'confirmPassword', label: 'Ulangi kata sandi baru', type: 'password', required: true },
      { name: 'vaultRecoveryKey', label: 'Kunci Pemulihan Data (opsional)', hint: 'Hanya untuk membuka data toko terenkripsi; bukan kode pengubah kata sandi.' },
    ],
    submit: 'Atur kata sandi baru',
    validate: (values) => values.recoveryCode.trim().length !== 64
      ? 'Account Recovery Code harus berisi 64 karakter.'
      : values.password.length < 8 || values.password.length > 128
        ? 'Kata sandi harus terdiri dari 8 sampai 128 karakter.'
        : values.password !== values.confirmPassword
          ? 'Kata sandi yang dimasukkan belum sama.'
          : null,
  });
  if (!value) return;
  const email = value.email.trim().toLowerCase();
  await supabase.resetPassword(email, value.recoveryCode.trim(), value.password);
  S.authMode = 'login';
  S.authEmail = email;
  try {
    await supabase.login(email, value.password);
    await completeLogin(value.password, value.vaultRecoveryKey);
  } catch (error) {
    renderAuth('Kata sandi akun berhasil diubah. Masuk kembali dengan kata sandi baru dan Kunci Pemulihan Data untuk membuka data toko: ' + error.message);
  }
}

function toast(msg, type = 'ok') {
  const t = $('#toast');
  const message = document.createElement('span');
  message.className = 'toast-message';
  message.textContent = msg;
  const close = document.createElement('button');
  close.className = 'toast-close';
  close.type = 'button';
  close.setAttribute('aria-label', 'Tutup notifikasi');
  close.textContent = '×';
  const dismiss = () => {
    clearTimeout(toast.t);
    t.classList.remove('show');
  };
  close.addEventListener('click', dismiss);
  t.replaceChildren(message, close);
  t.className = `toast show ${type === 'err' ? 'err' : 'ok'}`;
  t.setAttribute('role', type === 'err' ? 'alert' : 'status');
  t.setAttribute('aria-live', type === 'err' ? 'assertive' : 'polite');
  clearTimeout(toast.t);
  toast.t = setTimeout(dismiss, 4200);
}

/* ============ Dialog & formulir ============ */
function openDialog(html) {
  const d = $('#dlg');
  if (d.open) d.close();
  d.classList.remove('receipt-modal');
  d.innerHTML = html;
  d.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => d.close()));
  d.showModal();
  return d;
}

function fieldHtml(f) {
  const id = 'f_' + f.name;
  const common = `id="${id}" name="${f.name}"${f.required ? ' required' : ''}`;
  if (f.type === 'checkbox') return `<label class="check"><input type="checkbox" ${common}${f.value ? ' checked' : ''}> ${esc(f.label)}</label>`;
  let ctl;
  if (f.type === 'select') {
    ctl = `<select ${common} autocomplete="off">${f.options.map((o) => { const [v, l] = Array.isArray(o) ? o : [o, o]; return `<option value="${esc(v)}"${String(v) === String(f.value) ? ' selected' : ''}>${esc(l)}</option>`; }).join('')}</select>`;
  } else if (f.type === 'textarea') {
    ctl = `<textarea ${common} rows="2" autocomplete="off">${esc(f.value ?? '')}</textarea>`;
  } else {
    const num = f.type === 'number';
    const currency = f.type === 'currency';
    const type = ['email', 'password'].includes(f.type) ? f.type : num ? 'number' : 'text';
    ctl = `<input ${common} type="${type}"${num || currency ? ` inputmode="numeric"${num ? ` step="1"${f.min != null ? ` min="${f.min}"` : ''}` : ' data-currency'}` : ''} value="${esc(currency ? formatRupiahInput(f.value) : f.value ?? '')}"${f.placeholder ? ` placeholder="${esc(f.placeholder)}"` : ''} autocomplete="${type === 'password' ? 'new-password' : 'off'}">`;
  }
  return `<label class="field"><span>${esc(f.label)}</span>${ctl}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</label>`;
}

// Menampilkan formulir modal. Mengembalikan objek nilai, atau null jika dibatalkan.
function formModal({ title, fields = [], submit = 'Simpan', note = '', validate }) {
  return new Promise((resolve) => {
    const d = openDialog(`<form class="dlg-body form-dialog" autocomplete="off" novalidate>
      <header class="form-dialog-heading"><h2>${esc(title)}</h2>${note ? `<p class="muted">${esc(note)}</p>` : ''}</header>
      <div class="form-dialog-fields">${fields.map(fieldHtml).join('')}</div>
      <p class="err" id="dlg-err" role="alert"></p>
      <div class="row end form-dialog-actions"><button type="button" class="btn ghost" data-close>Batal</button><button class="btn primary">${esc(submit)}</button></div>
    </form>`);
    d.classList.add('form-dialog-open');
    let done = false;
    const finish = (v) => { if (done) return; done = true; if (d.open) d.close(); resolve(v); };
    const form = $('form', d);
    const fail = (msg, el) => { $('#dlg-err').textContent = msg; el && el.focus(); };
    form.querySelectorAll('[data-currency]').forEach((el) => bindRupiahInput(el));
    form.onsubmit = (e) => {
      e.preventDefault();
      const vals = {};
      for (const f of fields) {
        const el = form.elements[f.name];
        let v = f.type === 'checkbox' ? el.checked : el.value.trim();
        if (f.type === 'number') v = v === '' ? null : Number(v);
        if (f.type === 'currency') v = parseRupiahInput(v);
        if (f.required && (v === '' || v === null)) return fail(`${f.label} wajib diisi.`, el);
        if ((f.type === 'number' || f.type === 'currency') && v !== null && (!Number.isSafeInteger(v) || (f.min != null && v < f.min))) return fail(`${f.label} harus berupa bilangan bulat yang aman${f.min != null ? ' minimal ' + f.min : ''}.`, el);
        vals[f.name] = v;
      }
      const msg = validate && validate(vals);
      if (msg) return fail(msg);
      finish(vals);
    };
    d.addEventListener('close', () => {
      d.classList.remove('form-dialog-open');
      finish(null);
    }, { once: true });
    d.oncancel = () => finish(null);
    (form.querySelector('input:not([type=checkbox]),select,textarea') || form.querySelector('button.primary')).focus();
  });
}
const confirmModal = (title, submit = 'Ya, lanjutkan', note = '') => formModal({ title, submit, note }).then((v) => v !== null);

/* ============ Router ============ */
const ROUTES = {
  beranda: { title: 'Beranda', render: vBeranda },
  kasir: { title: 'Kasir', render: vKasir, mount: mKasir },
  produk: { title: 'Produk dan Stok', render: vProduk, mount: mProduk },
  belanja: { title: 'Belanja Barang', render: vBelanja },
  pengeluaran: { title: 'Pengeluaran', render: vPengeluaran },
  kasbon: { title: 'Kasbon', render: vKasbon, mount: mKasbon },
  laporan: { title: 'Laporan', render: vLaporan },
  zakat: { title: 'Zakat Usaha', render: vZakat, mount: mZakat },
  pengaturan: { title: 'Pengaturan', render: vPengaturan },
  menu: { title: 'Menu', render: vMenu },
};
const ASISTEN_OK = ['kasir', 'produk', 'kasbon'];
const NAV = [['beranda', 'Beranda', '⌂'], ['kasir', 'Kasir', '◉'], ['produk', 'Produk', '▤'], ['kasbon', 'Kasbon', '✎'], ['menu', 'Menu', '≡']];

function render() {
  if (!S.account) return renderAuth();
  let name = location.hash.replace(/^#\/?/, '') || 'beranda';
  if (!ROUTES[name]) name = 'beranda';
  if (!OWNER() && !ASISTEN_OK.includes(name)) name = 'kasir';
  const r = ROUTES[name];
  $('#toko').textContent = S.cfg.toko || 'WarungPintar';
  $('#judul').textContent = r.title;
  $('#role').innerHTML = `<span class="chip">${esc(S.account.email)}</span> ${OWNER() ? '' : '<span class="chip warn">Mode Asisten</span>'} <button class="btn small ghost" data-act="logout">Keluar</button>`;
  $('#sync').textContent = navigator.onLine ? 'Memeriksa sinkronisasi' : 'Luring';
  $('#sync').className = 'chip warn';
  $('#view').innerHTML = r.render();
  r.mount && r.mount();
  const nav = OWNER() ? NAV : NAV.filter((n) => ASISTEN_OK.includes(n[0]));
  const active = ['belanja', 'pengeluaran', 'laporan', 'zakat', 'pengaturan'].includes(name) ? 'menu' : name;
  $('#nav').dataset.count = String(nav.length);
  $('#nav').innerHTML = nav.map(([k, l, ic]) => `<a href="#/${k}" class="${k === active ? 'on' : ''}" ${k === active ? 'aria-current="page"' : ''} title="${esc(l)}"><span aria-hidden="true">${ic}</span><span class="nav-label">${esc(l)}</span></a>`).join('');
  window.scrollTo(0, 0);
}
async function refresh() { await load(); render(); }
window.addEventListener('hashchange', render);

/* ============ Beranda ============ */
function vBeranda() {
  const now = new Date();
  const demoSummary = smartKasbonDemoSummary();
  const today = L.summarize(S, L.startOfDay(now), L.endOfDay(now));
  const month = L.summarize(S, new Date(now.getFullYear(), now.getMonth(), 1), L.endOfDay(now));
  const piutang = L.totalReceivable(S.debts, S.payments);
  if (!S.products.length) {
    return `${demoSummary}<section class="nota"><h2>Mulai dengan menambahkan produk</h2><p>Tambahkan produk, lalu catat penjualan melalui menu Kasir. Ringkasan laba rugi akan diperbarui secara otomatis.</p><div class="row"><a class="btn primary" href="#/produk">Tambah produk</a></div></section>`;
  }
  const hs = L.healthScore(S, now);
  const low = L.lowStock(S.products, S.sales, now, Number(S.cfg.leadDays || 2));
  const slow = L.slowMoving(S.products, S.sales, now);
  const over = S.debts.filter((d) => L.isOverdue(d, S.payments, now));
  const cust = (id) => S.customers.find((c) => c.id === id) || { nama: 'Pelanggan' };
  return `
  ${demoSummary}
  <section class="nota hero">
    <p class="muted">Laba kotor hari ini</p>
    <p class="angka ${today.labaKotor < 0 ? 'neg' : 'pos'}">${rp(today.labaKotor)}</p>
    <p class="muted">Berdasarkan ${today.transaksi} transaksi dengan omzet ${rp(today.omzet)}</p>
  </section>
  <section class="grid2">
    <div class="stat"><span>Laba bersih bulan ini</span><b class="${month.labaBersih < 0 ? 'neg' : ''}">${rp(month.labaBersih)}</b></div>
    <div class="stat"><span>Piutang kasbon</span><b>${rp(piutang)}</b></div>
  </section>
  <section class="card">
    <h2>Kesehatan usaha</h2>
    ${hs.cukupData ? `
      <div class="score"><b>${hs.skor}</b><span>dari 100 poin</span></div>
      <div class="meter" role="img" aria-label="Skor ${hs.skor} dari 100"><i style="width:${hs.skor}%"></i></div>
      <ul class="plain small">
        <li>Margin bersih ${pct(hs.margin)}: ${hs.bagian.margin} dari 40 poin</li>
        <li>Perputaran stok ${hs.turnover.toFixed(2).replace('.', ',')}x per bulan: ${hs.bagian.stok} dari 30 poin</li>
        <li>Piutang ${pct(hs.rasioPiutang)} dari omzet: ${hs.bagian.piutang} dari 30 poin</li>
      </ul>` : ''}
    <ul class="plain">${hs.saran.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>
  </section>
  <section class="card">
    <h2>Perlu perhatian</h2>
    ${!low.length && !over.length && !slow.length ? '<p class="muted">Tidak ada hal yang memerlukan perhatian saat ini.</p>' : ''}
    ${low.length ? `<h3>Stok menipis (${low.length})</h3><ul class="rows">${low.slice(0, 6).map((x) => `<li><span>${esc(x.produk.nama)}<small>${esc(x.alasan)}</small></span><b>${x.produk.stok} ${esc(x.produk.satuan)}</b></li>`).join('')}</ul><a class="btn small" href="#/belanja">Catat belanja barang</a>` : ''}
    ${over.length ? `<h3>Kasbon melewati jatuh tempo (${over.length})</h3><ul class="rows">${over.slice(0, 5).map((d) => `<li><span>${esc(cust(d.customerId).nama)}<small>Jatuh tempo ${fmtDate(d.jatuhTempo)}</small></span><b>${rp(L.debtRemaining(d, S.payments))}</b></li>`).join('')}</ul><a class="btn small" href="#/kasbon">Lihat kasbon</a>` : ''}
    ${slow.length ? `<h3>Produk tidak terjual selama 30 hari (${slow.length})</h3><p class="muted small">${slow.slice(0, 5).map((p) => esc(p.nama)).join(', ')}${slow.length > 5 ? ', dan lainnya' : ''}. Nilai modal yang tertahan ${rp(L.inventoryValue(slow))}.</p>` : ''}
  </section>`;
}

/* ============ Kasir ============ */
function vKasir() {
  if (!S.products.length) return `<section class="nota"><h2>Belum ada produk</h2><p>Tambahkan produk untuk mulai mencatat penjualan. Riwayat transaksi tetap tersedia di bawah.</p><a class="btn primary" href="#/produk">Tambah produk</a></section><div id="pending-qris"></div><div id="recent-sales"></div>`;
  return `
  <div class="row search">
    <input id="q" type="search" placeholder="Cari berdasarkan nama atau barcode" value="${esc(S.q)}" autocomplete="off" aria-label="Cari produk berdasarkan nama atau barcode">
  </div>
  <div id="plist" class="pgrid"></div>
  <section id="cart" class="card cart"></section>
  <div id="pending-qris"></div>
  <div id="recent-sales"></div>`;
}
function mKasir() {
  if (!S.products.length) {
    renderPendingQris();
    renderRecentSales();
    return;
  }
  if (!S.jt) S.jt = L.ymd(L.addDays(new Date(), 14));
  renderPlist(); renderCart();
}
function renderPlist() {
  const box = $('#plist'); if (!box) return;
  const q = S.q.toLowerCase();
  const list = S.products.filter((p) => !q || p.nama.toLowerCase().includes(q) || (p.barcode || '').includes(q));
  box.innerHTML = list.length ? list.map((p) => `<button class="pbtn" data-act="add" data-id="${esc(p.id)}" ${p.stok <= 0 ? 'disabled' : ''}><b class="pbtn-name">${esc(p.nama)}</b><span class="pbtn-price">${rp(p.hargaJual)}</span><small class="pbtn-stock${p.stok <= p.stokMinimum ? ' neg' : ''}">${p.stok <= 0 ? 'Stok habis' : 'Stok ' + p.stok + ' ' + esc(p.satuan)}</small></button>`).join('') : '<p class="muted">Produk tidak ditemukan.</p>';
}
function cartTotal() { return L.sum(S.cart.map((c) => { const p = S.products.find((x) => x.id === c.id); return p ? p.hargaJual * c.qty : 0; })); }
function renderCart() {
  const box = $('#cart'); if (!box) return;
  const total = cartTotal();
  const rows = S.cart.map((c) => {
    const p = S.products.find((x) => x.id === c.id); if (!p) return '';
    return `<li class="line"><span>${esc(p.nama)}<small>${rp(p.hargaJual)}</small></span><span class="qty"><button class="btn small" data-act="dec" data-id="${esc(c.id)}" aria-label="Kurangi">−</button><input class="qty-input" type="number" data-cart-qty data-id="${esc(c.id)}" min="1" max="${p.stok}" step="1" inputmode="numeric" value="${c.qty}" aria-label="Jumlah ${esc(p.nama)}" required><button class="btn small" data-act="inc" data-id="${esc(c.id)}" aria-label="Tambah">+</button></span><b data-line-total="${esc(c.id)}">${rp(p.hargaJual * c.qty)}</b></li>`;
  }).join('');
  const custOpts = S.customers.map((c) => [c.id, c.nama]);
  const selectedQuote = S.smartKasbonQuote?.customerId === S.custId ? S.smartKasbonQuote : null;
  const quoteAmount = Math.max(0, Number(selectedQuote?.max_new_loan) || 0);
  const quoteMatchesCustomer = Boolean(selectedQuote && selectedQuote.customerId === S.custId);
  const quotePanel = !S.custId
    ? '<p class="muted small">Pilih pelanggan untuk melihat batas kasbon yang dapat diajukan.</p>'
    : S.smartKasbonQuoteLoading
      ? '<p class="muted small kasbon-limit-loading">Sedang menghitung batas kasbon pelanggan…</p>'
      : quoteMatchesCustomer
        ? `<section class="kasbon-limit-card" aria-live="polite">
            <span class="muted small">Maksimal kasbon yang bisa diajukan</span>
            <strong>${rp(quoteAmount)}</strong>
            <div class="kasbon-limit-meta">
              <span>Sisa limit pelanggan: <b>${rp(selectedQuote.customer_remaining)}</b></span>
              <span>Sisa kapasitas toko: <b>${rp(selectedQuote.shop_remaining)}</b></span>
            </div>
            ${S.smartKasbonQuoteError
              ? `<p class="err small">Pembaruan limit gagal: ${esc(S.smartKasbonQuoteError)}. Transaksi dikunci sampai limit berhasil diperiksa ulang.</p>`
              : S.smartKasbonQuoteRefreshing
                ? '<p class="muted small">Memperbarui limit…</p>'
                : `<p class="muted small">Diperbarui pukul ${new Date(selectedQuote.loadedAt).toLocaleTimeString('id-ID')} · pembaruan otomatis setiap 5 detik</p>`}
            ${quoteAmount <= 0 ? '<p class="err small">Kasbon belum dapat diajukan berdasarkan kondisi toko atau riwayat pelanggan.</p>' : total > quoteAmount ? `<p class="err small">Total keranjang ${rp(total)} melebihi batas yang tersedia ${rp(quoteAmount)}.</p>` : '<p class="muted small">Total keranjang masih dalam batas kasbon yang tersedia.</p>'}
          </section>`
        : S.smartKasbonQuoteError
          ? `<p class="err">${esc(S.smartKasbonQuoteError)}</p>`
          : '<p class="muted small">Memuat batas kasbon pelanggan…</p>';
  const kasbonCheckoutBlocked = S.metode === 'kasbon'
    && (!S.custId || S.smartKasbonQuoteLoading || S.smartKasbonQuoteRefreshing
      || !quoteMatchesCustomer || S.smartKasbonQuoteError || total > quoteAmount || quoteAmount <= 0);
  box.innerHTML = `
    <h2>Keranjang</h2>
    ${S.cart.length ? `<ul class="plain">${rows}</ul>` : '<p class="muted">Pilih produk untuk memulai transaksi.</p>'}
    <div class="total"><span>Total</span><b data-cart-total>${rp(total)}</b></div>
    <div class="seg" role="group" aria-label="Metode pembayaran">${['tunai', 'transfer', 'qris', 'kasbon'].map((m) => `<button class="${S.metode === m ? 'on' : ''}" data-act="metode" data-m="${m}" aria-pressed="${S.metode === m}">${m.toUpperCase() === 'QRIS' ? 'QRIS' : m[0].toUpperCase() + m.slice(1)}</button>`).join('')}</div>
    ${S.metode === 'tunai' ? `<label class="field"><span>Jumlah uang diterima</span><input id="terima" data-currency inputmode="numeric" value="${esc(formatRupiahInput(S.terima))}" placeholder="Opsional"></label>
      <div class="chips">${total ? `<button class="btn small" data-act="cash" data-v="${total}">Uang pas</button>` : ''}${[20000, 50000, 100000].map((v) => `<button class="btn small" data-act="cash" data-v="${v}">${rp(v)}</button>`).join('')}</div><p id="kembali" class="kembali"></p>` : ''}
    ${S.metode === 'transfer' ? `<section class="transfer-payment" aria-label="Informasi rekening transfer"><h3>Informasi rekening toko</h3>${transferAccountDetails()}<p class="muted small">Pastikan pembayaran telah diterima sebelum menyelesaikan transaksi.</p></section>` : ''}
    ${S.metode === 'kasbon' ? `<label class="field"><span>Pelanggan</span><select id="custsel"><option value="">Pilih pelanggan</option>${custOpts.map(([v, l]) => `<option value="${esc(v)}"${v === S.custId ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select></label>
      ${quotePanel}
      <button class="btn small" data-act="newcust">Tambah pelanggan baru</button>
      <label class="field"><span>Tanggal jatuh tempo</span><input id="jt" type="date" value="${esc(S.jt)}"></label>` : ''}
    ${S.metode === 'qris' ? (() => {
      const qrisImage = S.qrisPreview || S.cfg.qrisImage;
      if (OWNER()) {
        return `${qrisImage ? `<img class="qris-preview" src="${esc(qrisImage)}" alt="${S.qrisPreview ? 'Pratinjau QRIS baru' : 'QRIS toko'}">` : ''}
        <div class="row wrap">${S.qrisPreview
          ? '<button class="btn primary small" data-act="save-qris">Simpan QRIS</button><button class="btn ghost small" data-act="cancel-qris-preview">Batal</button>'
          : `<label class="btn small">${S.cfg.qrisImage ? 'Ganti gambar QRIS' : 'Tambah gambar QRIS'}<input id="qris-file-cart" type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" hidden></label>`}</div>
        <p class="muted small">${S.qrisPreview
          ? 'Pratinjau QRIS baru. Simpan QRIS terlebih dahulu sebelum menyimpan transaksi.'
          : S.cfg.qrisImage
            ? 'Pelanggan dapat membayar dengan QRIS statis setelah transaksi disimpan. Kasir perlu memverifikasi pembayaran secara manual.'
            : 'QRIS belum tersedia. Tambahkan dan simpan gambar QRIS melalui bagian ini.'}</p>`;
      }
      return S.cfg.qrisImage
        ? `<img class="qris-preview" src="${esc(S.cfg.qrisImage)}" alt="QRIS toko"><p class="muted small">Pelanggan dapat membayar dengan QRIS statis setelah transaksi disimpan. Kasir perlu memverifikasi pembayaran secara manual.</p>`
        : '<p class="err">QRIS belum tersedia. Silakan hubungi pemilik usaha untuk menambahkan QRIS terlebih dahulu.</p>';
    })() : ''}
    <button class="btn primary big" data-act="checkout" ${S.cart.length && !S.checkoutInProgress && (S.metode !== 'qris' || (S.cfg.qrisImage && !S.qrisPreview)) && !kasbonCheckoutBlocked ? '' : 'disabled'}>${S.checkoutInProgress ? 'Menyimpan transaksi…' : 'Simpan transaksi'}</button>
    ${S.cart.length ? '<button class="btn ghost small" data-act="clearcart">Kosongkan keranjang</button>' : ''}`;
  const received = $('#terima');
  if (received) bindRupiahInput(received, (value) => {
    S.terima = value == null ? '' : String(value);
    updateKembali();
  });
  updateKembali();
  renderPendingQris();
  renderRecentSales();
  syncKasbonQuoteAutoRefresh();
}
function updateKembali() {
  const el = $('#kembali'); if (!el) return;
  const t = Number(S.terima || 0), total = cartTotal();
  el.textContent = t ? (t >= total ? 'Uang kembalian: ' + rp(t - total) : 'Kekurangan: ' + rp(total - t)) : '';
  el.className = 'kembali' + (t && t < total ? ' neg' : '');
}
function updateCartQuantityInput(input, commit = false) {
  const item = S.cart.find((entry) => entry.id === input.dataset.id);
  const product = S.products.find((entry) => entry.id === input.dataset.id);
  if (!item || !product) return;
  const quantity = input.value === '' ? NaN : Number(input.value);
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > product.stok) {
    const message = !Number.isSafeInteger(quantity) || quantity < 1
      ? 'Masukkan jumlah minimal 1.'
      : `Stok ${product.nama} yang tersedia hanya ${product.stok}.`;
    input.setCustomValidity(message);
    input.setAttribute('aria-invalid', 'true');
    if (commit) {
      input.value = String(item.qty);
      input.setCustomValidity('');
      input.removeAttribute('aria-invalid');
      toast(message, 'err');
    }
    return;
  }
  input.setCustomValidity('');
  input.removeAttribute('aria-invalid');
  item.qty = quantity;
  const line = Array.from(document.querySelectorAll('#cart [data-line-total]'))
    .find((element) => element.dataset.lineTotal === item.id);
  if (line) line.textContent = rp(product.hargaJual * quantity);
  const total = $('#cart [data-cart-total]');
  if (total) total.textContent = rp(cartTotal());
  const checkoutButton = $('#cart [data-act="checkout"]');
  if (checkoutButton) {
    const quote = S.smartKasbonQuote?.customerId === S.custId ? S.smartKasbonQuote : null;
    const limit = Math.max(0, Number(quote?.max_new_loan) || 0);
    checkoutButton.disabled = !S.cart.length || S.checkoutInProgress
      || (S.metode === 'qris' && (!S.cfg.qrisImage || Boolean(S.qrisPreview)))
      || (S.metode === 'kasbon' && (!quote || S.smartKasbonQuoteLoading || S.smartKasbonQuoteRefreshing
        || Boolean(S.smartKasbonQuoteError) || cartTotal() > limit || limit <= 0));
  }
  updateKembali();
}

function addToCart(id) {
  const p = S.products.find((x) => x.id === id); if (!p) return;
  const c = S.cart.find((x) => x.id === id);
  if ((c ? c.qty : 0) + 1 > p.stok) return toast(`Stok ${p.nama} yang tersedia hanya ${p.stok}.`, 'err');
  if (c) c.qty++; else S.cart.push({ id, qty: 1 });
  renderCart();
}
async function checkout() {
  if (S.checkoutInProgress) return;
  if (!S.cart.length) return toast('Keranjang masih kosong. Tambahkan produk sebelum menyimpan transaksi.', 'err');
  S.checkoutInProgress = true;
  renderCart();
  try {
    const items = S.cart.map((c) => {
      const p = S.products.find((x) => x.id === c.id);
      if (!p) throw new Error('Produk pada keranjang tidak ditemukan. Muat ulang daftar produk, lalu coba kembali.');
      if (!Number.isSafeInteger(c.qty) || c.qty < 1 || c.qty > p.stok) {
        throw new Error(`Jumlah ${p.nama} tidak valid atau melebihi stok tersedia (${p.stok}).`);
      }
      return { productId: p.id, nama: p.nama, qty: c.qty, hargaJual: p.hargaJual, hargaBeliSaatItu: p.hargaBeli };
    });
    if (S.metode === 'qris' && S.qrisPreview) return toast('Simpan gambar QRIS baru sebelum membuat transaksi.', 'err');
    if (S.metode === 'qris' && !S.cfg.qrisImage) return toast('QRIS belum dikonfigurasi oleh pemilik usaha.', 'err');
    if (S.metode === 'qris') {
      const accepted = await confirmModal(
        'Simpan transaksi QRIS?',
        'Simpan',
        'Transaksi belum dianggap lunas. Setelah pelanggan membayar, kasir perlu mencocokkan pembayaran dan mengonfirmasikannya secara manual.',
      );
      if (!accepted) return;
    }
    const customer = S.metode === 'kasbon' ? S.customers.find((entry) => entry.id === S.custId) : null;
    const sale = {
      id: uid(),
      waktu: new Date().toISOString(),
      items,
      metode: S.metode,
      customerId: null,
      ...(S.account?.email ? { namaKasir: S.account.email } : {}),
      ...(S.metode === 'qris' ? { statusPembayaran: 'menunggu_konfirmasi' } : {}),
      ...(S.metode === 'tunai' || S.metode === 'transfer' ? { statusPembayaran: 'berhasil' } : {}),
      ...(customer ? { customerName: customer.nama } : {}),
    };
    const total = L.saleTotal(sale);
    if (items.some((item) => !Number.isSafeInteger(item.qty) || item.qty <= 0 || !Number.isSafeInteger(item.hargaJual) || item.hargaJual < 0 || !Number.isSafeInteger(item.hargaBeliSaatItu) || item.hargaBeliSaatItu < 0)
      || !Number.isSafeInteger(total)) return toast('Harga produk atau jumlah transaksi tidak valid. Pastikan nilainya berupa bilangan rupiah bulat.', 'err');
    if (S.metode === 'tunai' && S.terima) {
      const t = Number(S.terima);
      if (t < total) return toast('Jumlah uang yang diterima kurang dari total transaksi.', 'err');
      sale.diterima = t;
    }
    let debt = null;
    if (S.metode === 'kasbon') {
      if (!S.custId) return toast('Pilih pelanggan untuk mencatat kasbon.', 'err');
      if (!S.jt) return toast('Tentukan tanggal jatuh tempo.', 'err');
      sale.customerId = S.custId;
      debt = { id: uid(), customerId: S.custId, saleId: sale.id, jumlah: total, waktu: sale.waktu, jatuhTempo: L.dateToISO(S.jt), catatan: '' };
    }
    const saveLocal = () => db.atomic(['sales', 'products', 'debts'], (st) => {
      st('sales').put(sale);
      if (debt) st('debts').put(debt);
      items.forEach((i) => db.adjustStock(st, i.productId, -i.qty));
    });
    if (debt) await saveLocalWithLoanCompensation(debt, saveLocal);
    else await saveLocal();
    S.cart = []; S.terima = '';
    if (debt) smartKasbonLastLoad = 0;
    await load(); renderPlist(); renderCart();
    showReceipt(sale);
  } finally {
    S.checkoutInProgress = false;
    renderCart();
  }
}
function showReceipt(sale) {
  const cust = S.customers.find((c) => c.id === sale.customerId);
  S.receipt = sale;
  const text = L.receiptText(sale, S.cfg.toko);
  const pending = sale.statusPembayaran === 'menunggu_konfirmasi';
  const qris = pending && S.cfg.qrisImage
    ? `<section class="qris-payment"><h3>Pembayaran QRIS — ${rp(L.saleTotal(sale))}</h3><img class="qris-preview" src="${esc(S.cfg.qrisImage)}" alt="QRIS toko untuk transaksi ${esc(sale.id)}"><p>Pelanggan memindai QR ini dan membayar ${rp(L.saleTotal(sale))}. Konfirmasi hanya setelah pembayaran cocok pada aplikasi atau mutasi akun Anda.</p><span class="chip warn">Menunggu konfirmasi manual</span></section>`
    : '';
  const controls = pending
    ? `<button class="btn primary receipt-confirm" type="button" data-act="confirm-qris" data-id="${esc(sale.id)}">Simpan</button><button class="btn danger" type="button" data-act="cancel-qris" data-id="${esc(sale.id)}">Batal</button>`
    : '';
  const otherControls = pending ? '' : `<button class="btn" data-act="receipt-pdf" data-id="${esc(sale.id)}">Unduh PDF</button><button class="btn" data-act="receipt-jpg" data-id="${esc(sale.id)}">Unduh JPG</button><button class="btn primary" data-act="share-receipt" data-id="${esc(sale.id)}" data-format="pdf">Bagikan PDF</button><button class="btn" data-act="share-receipt" data-id="${esc(sale.id)}" data-format="jpg">Bagikan JPG</button><button class="btn" data-act="print-receipt">Cetak</button><a class="btn" href="${L.waLink(cust ? cust.wa : '', text)}" target="_blank" rel="noopener noreferrer">Buka WhatsApp (lampirkan manual)</a>`;
  const d = openDialog(`<div class="dlg-body receipt-dialog">${pending ? '' : '<button class="dialog-close no-print" type="button" data-close aria-label="Tutup modal" title="Tutup">×</button>'}<h2>${pending ? 'Menunggu pembayaran QRIS' : 'Transaksi tersimpan'}</h2>
    ${qris}<article class="receipt-paper" id="receipt-paper"><pre class="struk visually-hidden">${esc(text.replace(/\*/g, ''))}</pre></article>
    <div class="receipt-actions no-print">${controls}${otherControls}</div>${pending ? '' : '<p class="muted small no-print">WhatsApp tidak otomatis menerima file dari tautan pesan. Jika berbagi file tidak tersedia, unduh file, buka WhatsApp, lalu lampirkan secara manual.</p>'}</div>`);
  d.classList.add('receipt-modal');
  d.addEventListener('click', (event) => {
    if (event.target === d) d.close();
  });
  d.querySelectorAll('[data-close]').forEach((b) => (b.onclick = () => d.close()));
  try {
    const canvas = renderReceiptCanvas(sale, S.cfg);
    const image = document.createElement('img');
    image.className = 'receipt-image';
    image.alt = `Pratinjau struk transaksi ${sale.id}`;
    image.src = canvas.toDataURL('image/png');
    $('#receipt-paper', d).prepend(image);
  } catch (error) {
    console.error('Receipt preview failed', error);
    toast(`Pratinjau struk gagal dibuat: ${error.message}`, 'err');
  }
}
async function animatePendingQrisRemoval(id) {
  const row = Array.from(document.querySelectorAll('#pending-qris [data-sale-id]'))
    .find((item) => item.dataset.saleId === id);
  if (!row || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {};
  row.classList.add('qris-pending-exit');
  await new Promise((resolve) => setTimeout(resolve, 280));
  return () => row.classList.remove('qris-pending-exit');
}

function showConfirmedQrisInRecentSales(id) {
  const row = Array.from(document.querySelectorAll('#recent-sales [data-sale-id]'))
    .find((item) => item.dataset.saleId === id);
  if (!row) return;
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reduceMotion) {
    row.classList.add('qris-sale-arrival');
    row.addEventListener('animationend', () => row.classList.remove('qris-sale-arrival'), { once: true });
  }
  row.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
}

function renderPendingQris() {
  const box = $('#pending-qris');
  if (!box) return;
  const pending = S.sales.filter((sale) => sale.metode === 'qris' && sale.statusPembayaran === 'menunggu_konfirmasi');
  box.innerHTML = pending.length
    ? `<section class="card"><h2>QRIS menunggu konfirmasi (${pending.length})</h2><ul class="rows">${pending.map((sale) => `<li data-sale-id="${esc(sale.id)}"><span>${esc(sale.id)}<small>${fmtDate(sale.waktu)} · ${sale.items.map((item) => esc(item.nama)).join(', ')}</small></span><span class="right"><b>${rp(L.saleTotal(sale))}</b><button class="btn small" data-act="open-receipt" data-id="${esc(sale.id)}">Periksa pembayaran</button></span></li>`).join('')}</ul></section>`
    : '';
}
function renderRecentSales() {
  const box = $('#recent-sales');
  if (!box) return;
  const allSales = L.recentSales(S.sales, S.sales.length);
  const sales = allSales.slice(0, S.recentSalesLimit);
  const paymentStatus = (sale) => sale.statusPembayaran === 'menunggu_konfirmasi'
    ? 'Menunggu konfirmasi'
    : sale.statusPembayaran === 'dibatalkan'
      ? 'Dibatalkan'
      : sale.metode === 'kasbon'
        ? 'Kasbon'
        : !sale.statusPembayaran || sale.statusPembayaran === 'berhasil'
          ? 'Berhasil dibayar'
          : 'Status tidak diketahui';
  box.innerHTML = `<section class="card"><h2>Transaksi terbaru</h2>${sales.length
    ? `<ul class="rows">${sales.map((sale) => `<li data-sale-id="${esc(sale.id)}"><span>${esc(sale.id)}<small>${esc(fmtDateTime(sale.waktu))} · ${esc(String(sale.metode || 'tidak diketahui').toUpperCase())} · ${esc(paymentStatus(sale))}</small></span><span class="right"><b>${rp(L.saleTotal(sale))}</b><button class="btn small" data-act="open-receipt" data-id="${esc(sale.id)}">Lihat struk</button></span></li>`).join('')}</ul>${allSales.length > sales.length ? '<button class="btn small" data-act="more-recent-sales">Muat transaksi berikutnya</button>' : ''}`
    : '<p class="muted">Belum ada transaksi yang tercatat.</p>'}</section>`;
}
async function previewQrisFile(file) {
  if (!OWNER()) throw new Error('Hanya pemilik yang dapat mengatur QRIS toko.');
  if (!file || file.size > 1024 * 1024) throw new Error('Pilih gambar PNG atau JPEG berukuran maksimal 1 MB.');
  const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const png = file.type === 'image/png'
    && bytes.length === 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const jpeg = file.type === 'image/jpeg' && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (!png && !jpeg) throw new Error('File bukan gambar PNG atau JPEG yang valid.');
  if (typeof createImageBitmap !== 'function') throw new Error('Browser ini tidak mendukung validasi gambar QRIS. Perbarui browser, lalu coba kembali.');
  const image = await createImageBitmap(file);
  const validDimensions = image.width > 0 && image.height > 0 && image.width <= 4096 && image.height <= 4096 && image.width * image.height <= 16_777_216;
  image.close();
  if (!validDimensions) throw new Error('Dimensi gambar terlalu besar atau tidak valid (maksimal 4096 × 4096 piksel).');
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Gambar QRIS tidak dapat dibaca.'));
    reader.onerror = () => reject(reader.error || new Error('Gambar QRIS tidak dapat dibaca.'));
    reader.readAsDataURL(file);
  });
  S.qrisPreview = dataUrl;
  S.qrisFile = file;
  render();
  toast('Pratinjau QRIS siap. Simpan gambar untuk menerapkannya di toko.');
}
async function syncQrisCache() {
  if (!S.account?.storeId || !navigator.onLine) return;
  const image = await supabase.downloadStoreQris(S.account.storeId);
  if (!image) {
    if (S.cfg.qrisImage) await setCfg('qrisImage', '');
    return;
  }
  if (!['image/png', 'image/jpeg'].includes(image.type) || image.size > 1024 * 1024) {
    throw new Error('Berkas QRIS pada penyimpanan toko memiliki format atau ukuran yang tidak valid.');
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('File QRIS tersimpan tidak dapat dibaca.'));
    reader.onerror = () => reject(reader.error || new Error('File QRIS tersimpan tidak dapat dibaca.'));
    reader.readAsDataURL(image);
  });
  if (S.cfg.qrisImage !== dataUrl) await setCfg('qrisImage', dataUrl);
  S.qrisStorageError = '';
}

/* ============ Produk ============ */
function vProduk() {
  return `
  <div class="row search"><input id="pq" type="search" placeholder="Cari produk berdasarkan nama atau barcode" aria-label="Cari produk berdasarkan nama atau barcode" autocomplete="off">${OWNER() ? '<button class="btn primary" data-act="addprod">Tambah produk</button>' : ''}</div>
  <ul id="prodlist" class="rows tall"></ul>`;
}
function mProduk() { renderProdList(''); }
function renderProdList(q) {
  const box = $('#prodlist'); if (!box) return;
  q = q.toLowerCase();
  const list = S.products.filter((p) => !q || p.nama.toLowerCase().includes(q) || (p.barcode || '').includes(q)).sort((a, b) => a.nama.localeCompare(b.nama));
  box.innerHTML = list.length ? list.map((p) => {
    const margin = p.hargaJual > 0 ? (p.hargaJual - p.hargaBeli) / p.hargaJual : 0;
    return `<li><span>${esc(p.nama)}<small>${esc(p.kategori)}${p.barcode ? ' · Barcode ' + esc(p.barcode) : ''}${OWNER() ? ` · Harga beli ${rp(p.hargaBeli)} · Margin ${pct(margin)}` : ''}</small></span>
      <span class="right"><b>${rp(p.hargaJual)}</b><small class="${p.stok <= p.stokMinimum ? 'neg' : ''}">Stok ${p.stok} ${esc(p.satuan)}</small>
      ${OWNER() ? `<span class="acts"><button class="btn small" data-act="editprod" data-id="${esc(p.id)}">Ubah</button><button class="btn small ghost" data-act="delprod" data-id="${esc(p.id)}">Hapus</button></span>` : ''}</span></li>`;
  }).join('') : `<li class="muted">${S.products.length ? 'Produk tidak ditemukan.' : 'Belum ada produk. Pilih Tambah produk untuk memulai.'}</li>`;
}
async function productForm(p) {
  const kat = KATEGORI.includes(p?.kategori) || !p ? KATEGORI : [...KATEGORI, p.kategori];
  const v = await formModal({
    title: p ? 'Ubah produk' : 'Tambah produk',
    fields: [
      { name: 'nama', label: 'Nama produk', required: true, value: p?.nama },
      { name: 'kategori', label: 'Kategori', type: 'select', options: kat, value: p?.kategori || 'Sembako' },
      { name: 'hargaBeli', label: 'Harga beli per satuan (Rp)', type: 'currency', min: 0, required: true, value: p?.hargaBeli },
      { name: 'hargaJual', label: 'Harga jual per satuan (Rp)', type: 'currency', min: 0, required: true, value: p?.hargaJual },
      { name: 'stok', label: 'Stok saat ini', type: 'number', min: 0, required: true, value: p?.stok ?? 0, hint: p ? 'Ubah nilai ini untuk menyesuaikan jumlah stok fisik.' : '' },
      { name: 'stokMinimum', label: 'Batas stok minimum', type: 'number', min: 0, value: p?.stokMinimum ?? 5 },
      { name: 'satuan', label: 'Satuan', value: p?.satuan || 'pcs', required: true },
      { name: 'barcode', label: 'Barcode (opsional)', value: p?.barcode },
    ],
    validate: (x) => {
      if (x.hargaJual < x.hargaBeli) return 'Harga jual lebih rendah daripada harga beli. Periksa kembali untuk menghindari kerugian.';
      if (x.barcode && S.products.some((o) => o.barcode === x.barcode && o.id !== p?.id)) return 'Barcode ini telah digunakan oleh produk lain.';
      return '';
    },
  });
  if (!v) return;
  await db.put('products', { ...(p || { id: uid(), createdAt: new Date().toISOString() }), ...v, stokMinimum: v.stokMinimum ?? 5 });
  toast(p ? 'Produk diperbarui.' : 'Produk ditambahkan.');
  await refresh();
}

/* ============ Belanja barang ============ */
function vBelanja() {
  const list = [...S.purchases].sort((a, b) => b.waktu.localeCompare(a.waktu)).slice(0, 30);
  return `<p class="muted">Catat barang yang dibeli dari dana toko. Pilih barang untuk restock atau ketik nama baru agar produk dan stok awal dibuat otomatis. Total pembelian tercatat di riwayat belanja, bukan pengeluaran operasional.</p>
  <button class="btn primary big" data-act="addpurchase">Catat belanja barang</button>
  <h2>Riwayat pembelian stok</h2>
  <ul class="rows">${list.length ? list.map((b) => `<li><span>${esc(b.nama)} ×${b.qty}<small>${fmtDate(b.waktu)}${b.supplier ? ' · ' + esc(b.supplier) : ''}</small></span><b>${rp(b.total)}</b></li>`).join('') : '<li class="muted">Belum ada belanja tercatat.</li>'}</ul>`;
}
async function addPurchase() {
  return new Promise((resolve) => {
    const d = openDialog(`<form class="dlg-body form-dialog" autocomplete="off" novalidate>
      <header class="form-dialog-heading"><h2>Catat belanja barang</h2><p class="muted">Total pembelian tersimpan sebagai belanja stok, bukan pengeluaran operasional, agar harga pokok tidak dihitung dua kali pada laba.</p></header>
      <div class="form-dialog-fields">
        <label class="field purchase-product-field"><span>Nama barang</span><input id="purchase-product-query" type="text" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="purchase-suggestions" autocomplete="off" required><div id="purchase-suggestions" class="purchase-suggestions" role="listbox" hidden></div><small id="purchase-product-hint">Ketik untuk mencari barang atau menambahkan barang baru.</small></label>
        ${fieldHtml({ name: 'qty', label: 'Jumlah masuk', type: 'number', min: 1, required: true })}
        ${fieldHtml({ name: 'hargaBeli', label: 'Harga beli per satuan (Rp)', type: 'currency', min: 0, required: true })}
        ${fieldHtml({ name: 'supplier', label: 'Pemasok (opsional)' })}
        <section id="purchase-new-fields" class="purchase-new-fields" hidden>
          <h3>Detail produk baru</h3>
          ${fieldHtml({ name: 'kategori', label: 'Kategori', type: 'select', options: KATEGORI, value: 'Lainnya' })}
          ${fieldHtml({ name: 'hargaJual', label: 'Harga jual per satuan (Rp)', type: 'currency', min: 0, required: true })}
          ${fieldHtml({ name: 'stokMinimum', label: 'Batas stok minimum', type: 'number', min: 0, value: 5, required: true })}
          ${fieldHtml({ name: 'satuan', label: 'Satuan', value: 'pcs', required: true })}
          ${fieldHtml({ name: 'barcode', label: 'Barcode (opsional)' })}
        </section>
      </div>
      <p class="err" id="purchase-error" role="alert"></p>
      <div class="row end form-dialog-actions"><button type="button" class="btn ghost" data-close>Batal</button><button class="btn primary">Simpan belanja</button></div>
    </form>`);
    d.classList.add('form-dialog-open');

    let done = false;
    let selectedProductId = '';
    let createNewProduct = false;
    const finish = (value) => { if (done) return; done = true; if (d.open) d.close(); resolve(value); };
    const form = $('form', d);
    const query = $('#purchase-product-query', d);
    const suggestions = $('#purchase-suggestions', d);
    const newFields = $('#purchase-new-fields', d);
    const hint = $('#purchase-product-hint', d);
    const error = $('#purchase-error', d);
    const fail = (message, element) => { error.textContent = message; element?.focus(); };
    form.querySelectorAll('[data-currency]').forEach((el) => bindRupiahInput(el));

    const renderSuggestions = (showAll = false) => {
      const name = query.value.trim();
      const normalized = name.toLowerCase();
      const exactMatches = normalized
        ? S.products.filter((product) => product.nama.trim().toLowerCase() === normalized)
        : [];
      const selected = S.products.find((product) => product.id === selectedProductId && product.nama.trim().toLowerCase() === normalized);
      if (selected || exactMatches.length === 1) {
        const exact = selected || exactMatches[0];
        selectedProductId = exact.id;
        createNewProduct = false;
        newFields.hidden = true;
        suggestions.hidden = true;
        query.setAttribute('aria-expanded', 'false');
        hint.textContent = `Barang tersedia: ${exact.stok} ${exact.satuan}. Stok akan ditambah saat disimpan.`;
        return;
      }

      if (exactMatches.length !== 1) selectedProductId = '';
      if (exactMatches.length > 1) createNewProduct = false;
      const matches = S.products
        .filter((product) => !normalized || product.nama.toLowerCase().includes(normalized))
        .sort((a, b) => a.nama.localeCompare(b.nama))
        .slice(0, 8);

      if (normalized && !matches.length) createNewProduct = true;
      if (!normalized) createNewProduct = false;
      newFields.hidden = !createNewProduct;
      hint.textContent = exactMatches.length > 1
        ? 'Ada beberapa produk dengan nama yang sama. Pilih produk yang sesuai.'
        : createNewProduct
          ? 'Barang baru akan dibuat otomatis dengan jumlah masuk sebagai stok awal.'
          : 'Pilih saran untuk restock, atau pilih Tambah barang baru.';

      const options = matches.map((product) => `<button type="button" class="purchase-option" role="option" data-product-id="${esc(product.id)}"><b>${esc(product.nama)}</b><small>Stok ${product.stok} ${esc(product.satuan)} · ${esc(product.kategori)}</small></button>`).join('');
      const addNew = normalized && !exactMatches.length
        ? `<button type="button" class="purchase-option purchase-add-new" data-purchase-new>+ Tambah barang baru: <b>${esc(name)}</b></button>`
        : '';
      suggestions.innerHTML = options + addNew;
      suggestions.hidden = !(showAll || normalized) || (!options && !addNew);
      query.setAttribute('aria-expanded', String(!suggestions.hidden));
    };

    query.addEventListener('input', () => {
      createNewProduct = false;
      renderSuggestions();
      error.textContent = '';
    });
    query.addEventListener('focus', () => renderSuggestions(true));
    suggestions.addEventListener('click', (event) => {
      const option = event.target.closest('button');
      if (!option) return;
      if (option.dataset.productId) {
        const product = S.products.find((item) => item.id === option.dataset.productId);
        if (!product) return;
        query.value = product.nama;
        selectedProductId = product.id;
        createNewProduct = false;
        newFields.hidden = true;
        suggestions.hidden = true;
        query.setAttribute('aria-expanded', 'false');
        hint.textContent = `Barang tersedia: ${product.stok} ${product.satuan}. Stok akan ditambah saat disimpan.`;
      } else if (option.hasAttribute('data-purchase-new')) {
        selectedProductId = '';
        createNewProduct = true;
        newFields.hidden = false;
        suggestions.hidden = true;
        query.setAttribute('aria-expanded', 'false');
        hint.textContent = 'Barang baru akan dibuat otomatis dengan jumlah masuk sebagai stok awal.';
        $('#f_hargaJual', d).focus();
      }
    });
    form.onsubmit = async (event) => {
      event.preventDefault();
      const name = query.value.trim();
      const exactMatches = S.products.filter((product) => product.nama.trim().toLowerCase() === name.toLowerCase());
      const product = selectedProductId
        ? S.products.find((item) => item.id === selectedProductId)
        : exactMatches.length === 1 ? exactMatches[0] : null;
      const isNew = !product;
      if (!name) return fail('Nama barang wajib diisi.', query);
      if (exactMatches.length > 1 && !selectedProductId) return fail('Pilih salah satu produk dengan nama yang sama dari saran.', query);
      if (isNew && !createNewProduct) return fail('Pilih barang dari saran atau pilih Tambah barang baru.', query);

      const qty = Number(form.elements.qty.value);
      const hargaBeli = parseRupiahInput(form.elements.hargaBeli.value);
      if (!Number.isSafeInteger(qty) || qty < 1) return fail('Jumlah masuk harus berupa bilangan bulat minimal 1.', form.elements.qty);
      if (!Number.isSafeInteger(hargaBeli) || hargaBeli < 0) return fail('Harga beli harus berupa bilangan rupiah bulat yang valid.', form.elements.hargaBeli);
      const total = qty * hargaBeli;
      if (!Number.isSafeInteger(total)) return fail('Total belanja melebihi batas nilai yang dapat disimpan.', form.elements.hargaBeli);

      let newProduct = null;
      if (isNew) {
        const hargaJual = parseRupiahInput(form.elements.hargaJual.value);
        const stokMinimum = Number(form.elements.stokMinimum.value);
        const satuan = form.elements.satuan.value.trim();
        const barcode = form.elements.barcode.value.trim();
        if (!name) return fail('Nama barang wajib diisi.', query);
        if (!Number.isSafeInteger(hargaJual) || hargaJual < 0) return fail('Harga jual harus berupa bilangan rupiah bulat yang valid.', form.elements.hargaJual);
        if (hargaJual < hargaBeli) return fail('Harga jual lebih rendah daripada harga beli. Periksa kembali untuk menghindari kerugian.', form.elements.hargaJual);
        if (!Number.isSafeInteger(stokMinimum) || stokMinimum < 0) return fail('Batas stok minimum harus berupa bilangan bulat nol atau lebih.', form.elements.stokMinimum);
        if (!satuan) return fail('Satuan wajib diisi.', form.elements.satuan);
        if (barcode && S.products.some((item) => item.barcode === barcode)) return fail('Barcode ini telah digunakan oleh produk lain.', form.elements.barcode);
        newProduct = {
          id: uid(), createdAt: new Date().toISOString(), nama: name,
          kategori: form.elements.kategori.value, hargaBeli, hargaJual,
          stok: 0, stokMinimum, satuan, barcode,
        };
      }

      const target = product || newProduct;
      const purchase = {
        id: uid(), waktu: new Date().toISOString(), productId: target.id,
        nama: target.nama, qty, hargaBeli, total,
        supplier: form.elements.supplier.value.trim(),
      };
      const submit = form.querySelector('button.primary');
      submit.disabled = true;
      error.textContent = '';
      try {
        await withLoading(async () => {
          await db.recordPurchase(purchase, newProduct);
          finish(true);
          toast(isNew
            ? `${target.nama} ditambahkan dengan stok awal ${qty} ${target.satuan}.`
            : `Stok ${target.nama} bertambah sebanyak ${qty}.`);
          await refresh();
        }, 'Menyimpan belanja dan memperbarui data toko...');
      } catch (saveError) {
        console.error('Belanja barang gagal disimpan.', saveError);
        fail(saveError.message || 'Belanja barang gagal disimpan.');
        submit.disabled = false;
      }
    };
    d.addEventListener('close', () => { d.classList.remove('form-dialog-open'); finish(null); }, { once: true });
    d.oncancel = () => finish(null);
    query.focus();
    renderSuggestions(true);
  });
}

/* ============ Pengeluaran dan uang pribadi ============ */
function vPengeluaran() {
  const now = new Date(), from = new Date(now.getFullYear(), now.getMonth(), 1);
  const ex = S.expenses.filter((e) => L.inRange(e.waktu, from, now)).sort((a, b) => b.waktu.localeCompare(a.waktu));
  const wd = S.withdrawals.filter((e) => L.inRange(e.waktu, from, now)).sort((a, b) => b.waktu.localeCompare(a.waktu));
  const row = (e, kind, label) => `<li><span>${esc(label)}<small>${fmtDate(e.waktu)}${e.catatan ? ' · ' + esc(e.catatan) : ''}</small></span><span class="right"><b>${rp(e.jumlah)}</b><button class="btn small ghost" data-act="delmoney" data-kind="${kind}" data-id="${esc(e.id)}">Hapus</button></span></li>`;
  return `<section class="card"><h2>Pengeluaran usaha bulan ini</h2><p class="muted small">Contoh: listrik, sewa, gaji, dan biaya operasional lainnya. Pengeluaran ini mengurangi laba bersih.</p>
    <button class="btn primary" data-act="addexp">Catat pengeluaran</button>
    <ul class="rows">${ex.length ? ex.map((e) => row(e, 'expenses', e.kategori)).join('') : '<li class="muted">Belum ada pengeluaran bulan ini.</li>'}</ul>
    <p class="total"><span>Jumlah</span><b>${rp(L.sum(ex.map((e) => e.jumlah)))}</b></p></section>
  <section class="card"><h2>Uang pribadi diambil bulan ini</h2><p class="muted small">Uang yang Anda ambil dari usaha untuk keperluan pribadi. Dicatat terpisah, tidak dihitung sebagai biaya usaha.</p>
    <button class="btn" data-act="addwd">Catat penarikan pribadi</button>
    <ul class="rows">${wd.length ? wd.map((e) => row(e, 'withdrawals', 'Penarikan pribadi')).join('') : '<li class="muted">Belum ada penarikan yang tercatat.</li>'}</ul>
    <p class="total"><span>Jumlah</span><b>${rp(L.sum(wd.map((e) => e.jumlah)))}</b></p></section>`;
}
async function addMoney(kind) {
  const isExp = kind === 'expenses';
  const v = await formModal({
    title: isExp ? 'Catat pengeluaran usaha' : 'Catat penarikan pribadi',
    fields: [
      ...(isExp ? [{ name: 'kategori', label: 'Kategori', type: 'select', options: ['Listrik', 'Sewa', 'Gaji', 'Transportasi', 'Kemasan', 'Lainnya'], value: 'Listrik' }] : []),
      { name: 'jumlah', label: 'Jumlah (Rp)', type: 'currency', min: 1, required: true },
      { name: 'tanggal', label: 'Tanggal', type: 'date', value: L.ymd(new Date()), required: true },
      { name: 'catatan', label: 'Catatan (opsional)' },
    ],
  });
  if (!v) return;
  await db.put(kind, { id: uid(), kategori: v.kategori, jumlah: v.jumlah, waktu: L.dateToISO(v.tanggal), catatan: v.catatan });
  toast('Catatan berhasil disimpan.'); await refresh();
}

/* ============ Kasbon ============ */
function vKasbon() {
  const now = new Date();
  const cust = (id) => S.customers.find((c) => c.id === id) || { nama: 'Pelanggan', wa: '' };
  const orderedDebts = L.recentDebts(S.debts, S.sales);
  const open = orderedDebts.filter((d) => L.debtRemaining(d, S.payments) > 0);
  const closed = orderedDebts.filter((d) => L.debtRemaining(d, S.payments) <= 0);
  const row = (d) => {
    const c = cust(d.customerId), sisa = L.debtRemaining(d, S.payments), late = L.isOverdue(d, S.payments, now);
    const createdAt = L.debtCreatedAt(d, S.sales);
    const settledAt = sisa <= 0 ? L.debtSettledAt(d, S.payments) : null;
    return `<li><span>${esc(c.nama)}
      <small>Transaksi: ${esc(fmtDateTime(createdAt))}</small>
      <small class="${late ? 'neg' : ''}">${late ? 'Jatuh tempo terlewat: ' : 'Jatuh tempo: '}${fmtDate(d.jatuhTempo)}${d.catatan ? ' · ' + esc(d.catatan) : ''}</small>
      ${sisa <= 0 ? `<small>Pelunasan: ${esc(fmtDateTime(settledAt))}</small>` : ''}
      </span>
      <span class="right"><b>${rp(sisa)}</b><small>dari total ${rp(d.jumlah)}</small><span class="acts">${sisa > 0 ? `<button class="btn small" data-act="paydebt" data-id="${esc(d.id)}">Catat pembayaran</button><a class="btn small ghost" target="_blank" rel="noopener" href="${L.waLink(c.wa, L.reminderText(c.nama, sisa, S.cfg.toko, d.jatuhTempo))}">Kirim pengingat</a>` : '<span class="chip ok">Lunas</span>'}</span></span></li>`;
  };
  const demoBanner = smartKasbonDemoSummary()
    + (S.smartKasbon?.demo_mode === true && S.smartKasbon?.demo_expires_at
      ? `<p class="muted small">Akun simulasi berlaku sampai ${esc(fmtDateTime(S.smartKasbon.demo_expires_at))}.</p>`
      : '');
  return `${demoBanner}<section class="grid2"><div class="stat"><span>Total piutang</span><b>${rp(L.totalReceivable(S.debts, S.payments))}</b></div><div class="stat"><span>Pelanggan</span><b>${S.customers.length}</b></div></section>
  <div class="row"><button class="btn primary" data-act="newcust2">Tambah pelanggan</button>${OWNER() ? '<button class="btn" data-act="manualdebt">Catat kasbon manual</button>' : ''}</div>
  <h2>Belum lunas</h2><ul class="rows tall">${open.length ? open.map(row).join('') : '<li class="muted">Tidak ada kasbon yang belum lunas.</li>'}</ul>
  <button class="btn ghost small" data-act="togglelunas">${S.showLunas ? 'Sembunyikan' : 'Tampilkan'} kasbon lunas (${closed.length})</button>
  ${S.showLunas ? `<ul class="rows tall">${closed.map(row).join('')}</ul>` : ''}`;
}

async function newCustomer() {
  const v = await formModal({
    title: 'Tambah pelanggan',
    fields: [{ name: 'nama', label: 'Nama pelanggan', required: true }, { name: 'wa', label: 'Nomor WhatsApp (opsional)', type: 'tel', placeholder: 'Contoh: 0812...' }],
    validate: (x) => (x.wa && L.waNumber(x.wa).length < 10 ? 'Nomor WhatsApp terlalu pendek. Periksa kembali.' : ''),
  });
  if (!v) return null;
  const c = { id: uid(), nama: v.nama, wa: v.wa };
  await db.put('customers', c); S.customers.push(c);
  return c;
}
async function payDebt(id) {
  if (S.processingDebtIds.has(id)) return;
  const d = S.debts.find((x) => x.id === id);
  if (!d) return toast('Data kasbon tidak ditemukan.', 'err');
  S.processingDebtIds.add(id);
  try {
    const sisa = L.debtRemaining(d, S.payments);
    if (sisa <= 0) return toast('Kasbon ini telah lunas.', 'err');
    const v = await formModal({
      title: 'Catat pembayaran kasbon',
      note: `Sisa kasbon: ${rp(sisa)}. Waktu pencatatan ditetapkan oleh server.`,
      fields: [{ name: 'jumlah', label: 'Jumlah dibayar (Rp)', type: 'currency', min: 1, required: true, value: sisa }],
      validate: (x) => (x.jumlah > sisa ? `Melebihi sisa kasbon (${rp(sisa)}).` : ''),
    });
    if (!v) return;
    const payment = { id: uid(), debtId: id, jumlah: v.jumlah };
    const expected = cloud.currentContext();
    const paymentId = await L.pseudonymousUuid('payment', payment.id, expected?.storeId);
    const backendPayment = {
      id: paymentId,
      loan_id: await L.pseudonymousUuid('loan', id, expected?.storeId),
      amount: payment.jumlah,
    };
    let paidOff = false;
    try {
      const result = await smartKasbonMutationWithRetry(
        'payment', { payment: backendPayment }, 'void_payment',
        { payment_id: paymentId }, expected,
      );
      if (!result?.paid_at || !Number.isFinite(new Date(result.paid_at).getTime())) {
        throw new Error('Server tidak mengembalikan waktu pembayaran yang valid.');
      }
      payment.waktu = new Date(result.paid_at).toISOString();
      await db.atomic(['debts', 'payments'], (store) => {
        const debtRequest = store('debts').get(id);
        debtRequest.onsuccess = () => {
          const currentDebt = debtRequest.result;
          if (!currentDebt) throw new Error('Kasbon tidak ditemukan saat menyimpan pembayaran.');
          const paymentsRequest = store('payments').getAll();
          paymentsRequest.onsuccess = () => {
            const status = L.validateDebtPayment(currentDebt, paymentsRequest.result, v.jumlah);
            store('payments').put(payment);
            paidOff = status.isPaid;
          };
        };
      });
    } catch (error) {
      try {
        assertSmartKasbonContext(expected);
        await cloud.smartKasbon('void_payment', { payment_id: paymentId });
      } catch (compensationError) {
        throw new Error(`Pembayaran tercatat di server, tetapi penyimpanan lokal gagal dan pembatalan otomatis juga gagal. Hubungi pemilik toko sebelum mencoba ulang. Detail: ${compensationError.message}`);
      }
      throw error;
    }
    toast(paidOff ? 'Kasbon telah lunas.' : 'Pembayaran kasbon berhasil dicatat.');
    await refresh();
    await fetchSmartKasbon(true);
  } finally {
    S.processingDebtIds.delete(id);
  }
}
async function manualDebt() {
  if (!S.customers.length && !(await newCustomer())) return;
  const v = await formModal({
    title: 'Catat kasbon secara manual',
    fields: [
      { name: 'customerId', label: 'Pelanggan', type: 'select', options: S.customers.map((c) => [c.id, c.nama]), value: S.customers[0].id },
      { name: 'jumlah', label: 'Jumlah (Rp)', type: 'currency', min: 1, required: true },
      { name: 'jt', label: 'Jatuh tempo', type: 'date', value: L.ymd(L.addDays(new Date(), 14)), required: true },
      { name: 'catatan', label: 'Catatan (opsional)' },
    ],
  });
  if (!v) return;
  const debt = { id: uid(), customerId: v.customerId, saleId: null, jumlah: v.jumlah, waktu: new Date().toISOString(), jatuhTempo: L.dateToISO(v.jt), catatan: v.catatan };
  await saveLocalWithLoanCompensation(debt, () => db.put('debts', debt));
  toast('Kasbon dicatat.'); await refresh(); await fetchSmartKasbon(true);
}

/* ============ Laporan ============ */
function repRange() {
  const now = new Date(), r = S.rep;
  let from, to = L.endOfDay(now);
  if (r.preset === 'hari') from = L.startOfDay(now);
  else if (r.preset === '7') from = L.startOfDay(L.addDays(now, -6));
  else if (r.preset === '30') from = L.startOfDay(L.addDays(now, -29));
  else if (r.preset === 'bulan') from = new Date(now.getFullYear(), now.getMonth(), 1);
  else if (r.preset === 'lalu') { from = new Date(now.getFullYear(), now.getMonth() - 1, 1); to = L.endOfDay(new Date(now.getFullYear(), now.getMonth(), 0)); }
  else {
    from = L.startOfDay(new Date(r.from + 'T12:00:00')); to = L.endOfDay(new Date(r.to + 'T12:00:00'));
    if (from > to) [from, to] = [L.startOfDay(to), L.endOfDay(from)];
  }
  return [from, to];
}
function barChart(series) {
  const W = 720, H = 220, left = 72, right = 18, top = 24, bottom = 38;
  const plotW = W - left - right, plotH = H - top - bottom;
  const max = Math.max(...series.map((s) => s.omzet), 1);
  const step = series.length > 1 ? plotW / series.length : plotW;
  const labelStep = Math.max(1, Math.ceil(series.length / (window.innerWidth < 520 ? 5 : 8)));
  const grid = [0, .25, .5, .75, 1].map((level) => {
    const y = top + plotH * (1 - level);
    return `<line x1="${left}" y1="${y}" x2="${W - right}" y2="${y}" class="chart-grid"/><text x="${left - 8}" y="${y + 4}" text-anchor="end" class="chart-axis">${level ? rp(max * level).replace(',00', '') : '0'}</text>`;
  }).join('');
  const bars = series.map((s, i) => {
    const h = s.omzet / max * plotH;
    const x = left + i * step + Math.min(step * .18, 6);
    const width = Math.max(3, step * .64);
    return `<rect x="${x.toFixed(1)}" y="${(top + plotH - h).toFixed(1)}" width="${width.toFixed(1)}" height="${h.toFixed(1)}" rx="3"><title>${fmtDate(s.date)}: ${rp(s.omzet)}</title></rect>`;
  }).join('');
  const labels = series.map((s, i) => i % labelStep === 0 || i === series.length - 1
    ? `<text x="${(left + i * step + step / 2).toFixed(1)}" y="${H - 10}" text-anchor="middle" class="chart-label">${s.date.slice(5)}</text>` : '').join('');
  return `<div class="chart-wrap"><svg viewBox="0 0 ${W} ${H}" class="chart" role="img" aria-label="Grafik omzet harian"><g>${grid}${bars}${labels}</g></svg></div>`;
}
function vLaporan() {
  const [from, to] = repRange();
  const s = L.summarize(S, from, to);
  const series = L.dailySeries(S.sales, from, to);
  const sold = L.soldProducts(S.sales, from, to);
  const byKat = {};
  S.expenses.filter((e) => L.inRange(e.waktu, from, to)).forEach((e) => (byKat[e.kategori] = (byKat[e.kategori] || 0) + e.jumlah));
  const P = [['hari', 'Hari ini'], ['7', '7 hari terakhir'], ['30', '30 hari terakhir'], ['bulan', 'Bulan ini'], ['lalu', 'Bulan lalu'], ['kustom', 'Pilih tanggal']];
  const r = (l, v, cls = '') => `<tr class="${cls}"><td>${l}</td><td class="num">${v}</td></tr>`;
  const printRows = sold.map((item, index) => `<tr><td>${index + 1}</td><td>${esc(item.nama)}</td><td class="num">${item.qty}</td><td class="num">${rp(item.omzet / item.qty)}</td><td class="num">${rp(item.omzet)}</td></tr>`).join('');
  const printTotal = sold.reduce((sum, item) => sum + item.omzet, 0);
  return `<section class="report-page"><section class="card no-print report-filter"><label class="field"><span>Periode</span><select id="rp">${P.map(([v, l]) => `<option value="${v}"${S.rep.preset === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
    ${S.rep.preset === 'kustom' ? `<div class="row report-date-range"><label class="field"><span>Dari</span><input id="rf" type="date" value="${S.rep.from}"></label><label class="field"><span>Sampai</span><input id="rt" type="date" value="${S.rep.to}"></label></div>` : ''}</section>
  <section class="card report-profit"><h2>Laba rugi</h2><p class="muted small">${fmtDate(from)} hingga ${fmtDate(to)} · ${esc(S.cfg.toko || 'WarungPintar')}</p>
    <table class="tbl">${r('Omzet penjualan', rp(s.omzet))}${r('Harga pokok penjualan', '−' + rp(s.hpp))}${r('<b>Laba kotor</b>', '<b>' + rp(s.labaKotor) + '</b>', 'sub')}${r('Pengeluaran usaha', '−' + rp(s.pengeluaran))}${r('<b>Laba bersih</b>', '<b class="' + (s.labaBersih < 0 ? 'neg' : 'pos') + '">' + rp(s.labaBersih) + '</b>', 'sub')}${r('Margin bersih', s.omzet ? pct(s.labaBersih / s.omzet) : '-')}${r('Jumlah transaksi', s.transaksi)}${r('Penarikan pribadi (tidak dihitung sebagai biaya)', rp(s.prive))}${r('Sisa piutang kasbon', rp(L.totalReceivable(S.debts, S.payments)))}</table></section>
  <section class="card report-chart"><h2>Omzet harian</h2>${series.length > 62 ? '<p class="muted">Periode terlalu panjang untuk grafik harian. Pilih periode maksimal 2 bulan.</p>' : s.omzet ? barChart(series) : '<p class="muted">Belum ada penjualan pada periode ini.</p>'}</section>
  <section class="card report-sold"><h2>Barang terjual (${sold.length} jenis)</h2>${sold.length ? `<div class="table-wrap"><table class="tbl"><thead><tr><th>Nama produk</th><th class="num">Jumlah terjual</th><th class="num">Omzet</th><th class="num">Laba kotor</th></tr></thead><tbody>${sold.map((item) => `<tr><td data-label="Nama produk">${esc(item.nama)}</td><td class="num" data-label="Jumlah terjual">${item.qty}</td><td class="num" data-label="Omzet">${rp(item.omzet)}</td><td class="num" data-label="Laba kotor">${rp(item.laba)}</td></tr>`).join('')}</tbody></table></div>` : '<p class="muted">Belum ada produk yang terjual pada periode ini.</p>'}</section>
  ${Object.keys(byKat).length ? `<section class="card"><h2>Pengeluaran per kategori</h2><ul class="rows">${Object.entries(byKat).map(([k, v]) => `<li><span>${esc(k)}</span><b>${rp(v)}</b></li>`).join('')}</ul></section>` : ''}
  <div class="report-actions row wrap no-print"><button class="btn primary" data-act="xlsx">Unduh Excel (.xlsx)</button><button class="btn" data-act="csv">Unduh CSV</button><button class="btn" data-act="print">Cetak atau simpan PDF</button></div>
  <section id="report-print" class="report-print" aria-hidden="true"><header><h1>Laporan Barang Terjual</h1><p>${esc(S.cfg.toko || 'WarungPintar')}</p><p>Periode: ${fmtDate(from)} hingga ${fmtDate(to)}</p></header><table><thead><tr><th>No.</th><th>Nama Barang</th><th>Jumlah</th><th>Harga Satuan Rata-rata</th><th>Total Penjualan</th></tr></thead><tbody>${sold.length ? printRows : '<tr><td colspan="5">Tidak ada barang terjual pada periode ini.</td></tr>'}</tbody>${sold.length ? `<tfoot><tr><td colspan="4">Total penjualan</td><td>${rp(printTotal)}</td></tr></tfoot>` : ''}</table><footer>Dicetak pada ${new Date().toLocaleString('id-ID')}</footer></section></section>`;
}
function downloadFile(name, mime, content) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([content], { type: mime }));
  a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function exportCSV() {
  const [from, to] = repRange();
  const rows = salesRows(from, to);
  downloadFile(`laporan-penjualan-${L.ymd(from)}_${L.ymd(to)}.csv`, 'text/csv;charset=utf-8', '\ufeff' + rows.map((r) => r.map(L.csvCell).join(',')).join('\r\n'));
}
function salesRows(from, to) {
  const rows = [['Waktu', 'ID transaksi', 'Status pembayaran', 'Produk', 'Jumlah', 'Harga jual', 'Harga beli saat itu', 'Subtotal', 'Laba', 'Cara bayar']];
  for (const s of S.sales.filter((x) => L.saleCountsAsRevenue(x) && L.inRange(x.waktu, from, to)).sort((a, b) => a.waktu.localeCompare(b.waktu))) {
    for (const i of s.items) rows.push([new Date(s.waktu).toLocaleString('id-ID'), s.id, s.statusPembayaran || (s.metode === 'kasbon' ? 'kasbon' : 'berhasil'), i.nama, i.qty, i.hargaJual, i.hargaBeliSaatItu, i.qty * i.hargaJual, (i.hargaJual - i.hargaBeliSaatItu) * i.qty, s.metode]);
  }
  return rows;
}
function exportXlsx() {
  const [from, to] = repRange();
  const bytes = createXlsx(salesRows(from, to));
  downloadFile(`laporan-penjualan-${L.ymd(from)}_${L.ymd(to)}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', bytes);
}

/* ============ Zakat ============ */
function vZakat() {
  const value = (key, fallback = '') => esc(S.cfg[key] ?? fallback);
  const amount = (id, key, label) => `<label>${label}<input id="${id}" type="number" min="0" step="1" inputmode="numeric" value="${value(key)}"></label>`;
  const saved = S.cfg.zakatLastCalculation;
  const savedAt = saved ? Date.parse(saved.waktuSimpan || saved.waktuHitung) : NaN;
  return `<section class="card">
    <h2>Kalkulator zakat usaha</h2>
    <p class="muted small">Kalkulasi zakat perdagangan berdasarkan data yang dimasukkan pemilik. Verifikasi nisab, haul, harga emas, dan kewajiban kepada lembaga zakat.</p>
    <div class="grid2">
      <label>Nama usaha<input id="z-nama" value="${value('znama')}"></label>
      <label>Jenis usaha<select id="z-jenis">
        <option value="perdagangan" ${value('zjenis', 'perdagangan') === 'perdagangan' ? 'selected' : ''}>Perdagangan</option>
        <option value="lainnya" ${value('zjenis') === 'lainnya' ? 'selected' : ''}>Lainnya (belum didukung)</option>
      </select></label>
      ${amount('z-kas', 'zkas', 'Kas usaha (Rp)')}
      ${amount('z-bank', 'zbank', 'Saldo rekening usaha (Rp)')}
      ${amount('z-persediaan', 'zpersediaan', 'Nilai pasar persediaan (Rp)')}
      ${amount('z-keuntungan', 'zkeuntungan', 'Keuntungan belum tercakup (Rp)')}
      ${amount('z-harta-lain', 'zhartaLain', 'Harta perdagangan lain (Rp)')}
      ${amount('z-piutang', 'zpiutang', 'Piutang diperkirakan tertagih (Rp)')}
      ${amount('z-piutang-macet', 'zpiutangMacet', 'Piutang bermasalah (Rp)')}
      ${amount('z-utang', 'zutang', 'Utang jatuh tempo (Rp)')}
      ${amount('z-utang-lain', 'zutangLain', 'Utang belum jatuh tempo (Rp)')}
      <label>Tanggal mulai haul<input id="z-mulai" type="date" value="${value('zmulai')}"></label>
      <label>Tanggal perhitungan<input id="z-tanggal" type="date" value="${value('ztanggal', L.ymd(new Date()))}"></label>
      ${amount('z-emas', 'hargaEmas', 'Harga emas per gram (Rp)')}
      <label>Sumber harga emas<input id="z-sumber" value="${value('zsumber')}"></label>
      <label>Tanggal acuan harga emas<input id="z-emas-tanggal" type="date" value="${value('zemasTanggal')}"></label>
      <label class="row"><input id="z-haul-confirm" type="checkbox" ${S.cfg.zhaulConfirm ? 'checked' : ''}> Saya mengonfirmasi kepemilikan harta berkesinambungan selama haul</label>
    </div>
    <div id="z-hasil" aria-live="polite"></div>
    ${Number.isFinite(savedAt) ? `<p class="muted small">Perhitungan terakhir disimpan ${esc(new Date(savedAt).toLocaleString('id-ID'))}.</p>` : ''}
    <a class="btn ghost" href="https://donasi.lazismu.org/zakatperusahaan" target="_blank" rel="noopener noreferrer">Buka Zakat Perusahaan Lazismu</a>
  </section>`;
}
function mZakat() {
  const fields = [
    ['z-nama', 'znama'], ['z-jenis', 'zjenis'],
    ['z-kas', 'zkas'], ['z-bank', 'zbank'], ['z-persediaan', 'zpersediaan'], ['z-keuntungan', 'zkeuntungan'],
    ['z-harta-lain', 'zhartaLain'], ['z-piutang', 'zpiutang'], ['z-piutang-macet', 'zpiutangMacet'],
    ['z-utang', 'zutang'], ['z-utang-lain', 'zutangLain'],
    ['z-mulai', 'zmulai'], ['z-tanggal', 'ztanggal'], ['z-emas', 'hargaEmas'],
    ['z-sumber', 'zsumber'], ['z-emas-tanggal', 'zemasTanggal'], ['z-haul-confirm', 'zhaulConfirm'],
  ];
  const amountFields = new Set(['z-kas', 'z-bank', 'z-persediaan', 'z-keuntungan', 'z-harta-lain', 'z-piutang', 'z-piutang-macet', 'z-utang', 'z-utang-lain', 'z-emas']);
  const requiredAmounts = ['z-kas', 'z-bank', 'z-persediaan', 'z-keuntungan', 'z-harta-lain', 'z-piutang', 'z-utang'];
  const validDate = (date) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return false;
    const parsed = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date;
  };
  const calculate = () => {
    const output = $('#z-hasil');
    const values = {};
    for (const id of amountFields) {
      const input = $('#' + id);
      const value = input.value === '' ? null : Number(input.value);
      if (value !== null && (!Number.isSafeInteger(value) || value < 0)) {
        input.setAttribute('aria-invalid', 'true');
        output.innerHTML = `<p class="err">${esc(input.previousElementSibling?.textContent || 'Nominal')} harus berupa bilangan rupiah bulat yang tidak negatif.</p>`;
        S.lastZakat = null;
        return;
      }
      input.removeAttribute('aria-invalid');
      values[id] = value;
    }
    const source = $('#z-sumber').value.trim();
    const goldDate = $('#z-emas-tanggal').value;
    const startDate = $('#z-mulai').value;
    const date = $('#z-tanggal').value;
    const calculationDateValid = validDate(date) && date <= L.ymd(new Date());
    const startDateValid = validDate(startDate) && calculationDateValid && startDate <= date;
    const goldDateValid = validDate(goldDate) && calculationDateValid && goldDate <= date;
    const validGoldReference = Boolean(values['z-emas'] > 0 && source && goldDateValid);
    const hijriStart = startDateValid ? L.hijriDateParts(startDate) : null;
    const hijriEnd = calculationDateValid ? L.hijriDateParts(date) : null;
    const calendarAvailable = Boolean(hijriStart && hijriEnd);
    const elapsedHijriYear = startDateValid && calculationDateValid && calendarAvailable && L.haulCompleted(startDate, date);
    const haulConfirmed = $('#z-haul-confirm').checked;
    const haul = elapsedHijriYear && haulConfirmed;
    const amountsComplete = requiredAmounts.every((id) => values[id] !== null);
    const businessName = $('#z-nama').value.trim();
    const businessType = $('#z-jenis').value;
    const parsedValues = Object.fromEntries([...amountFields].map((id) => [id, values[id] ?? 0]));
    let result;
    try {
      result = L.zakatTijarah({
        kas: parsedValues['z-kas'] + parsedValues['z-bank'],
        persediaan: parsedValues['z-persediaan'],
        piutang: parsedValues['z-piutang'],
        hartaLain: parsedValues['z-keuntungan'] + parsedValues['z-harta-lain'],
        utang: parsedValues['z-utang'],
        hargaEmas: validGoldReference ? parsedValues['z-emas'] : 0,
        haul,
      });
    } catch (error) {
      output.innerHTML = `<p class="err">${esc(error.message)}</p>`;
      S.lastZakat = null;
      return;
    }
    const supportedBusiness = businessType === 'perdagangan';
    const complete = Boolean(businessName && supportedBusiness && calculationDateValid && startDateValid && calendarAvailable && validGoldReference && amountsComplete);
    const warning = [];
    if (!businessName) warning.push('Isi nama usaha.');
    if (!businessType) warning.push('Pilih jenis usaha.');
    else if (!supportedBusiness) warning.push('Metode ini khusus usaha perdagangan barang; metode jasa/lainnya tidak dihitung.');
    if (!amountsComplete) warning.push('Lengkapi nominal kas, rekening, persediaan, keuntungan, harta lain, piutang tertagih, dan utang jatuh tempo. Isi 0 bila tidak ada.');
    if (!calculationDateValid) warning.push('Isi tanggal perhitungan yang valid dan tidak melewati hari ini.');
    if (!startDateValid) warning.push('Isi tanggal mulai haul yang valid dan tidak melewati tanggal perhitungan.');
    else if (!calendarAvailable) warning.push('Kalender Hijriah Umm al-Qura tidak tersedia di browser ini; verifikasi haul secara manual sebelum menetapkan kewajiban.');
    if (!validGoldReference) warning.push('Harga emas belum dapat digunakan. Isi harga manual, sumber, dan tanggal yang valid dan tidak melewati tanggal perhitungan; layanan harga otomatis tidak tersedia.');
    if (!startDateValid || !calculationDateValid) warning.push('Status haul belum dapat ditentukan karena tanggal/periode tidak lengkap.');
    else if (!elapsedHijriYear) warning.push('Menurut perkiraan kalender Umm al-Qura, satu tahun Hijriah belum terpenuhi.');
    else if (!haulConfirmed) warning.push('Satu tahun Hijriah menurut kalender telah terlewati, tetapi konfirmasi kesinambungan kepemilikan harta masih diperlukan.');
    const status = !complete
      ? 'Data usaha belum lengkap atau metode usaha ini tidak didukung; kewajiban zakat belum dapat disimpulkan.'
      : !result.capaiNisab
        ? 'Harta bersih belum mencapai nisab.'
        : !elapsedHijriYear
          ? 'Nisab tercapai, tetapi haul satu tahun Hijriah belum terpenuhi.'
          : !haulConfirmed
            ? 'Perkiraan waktu haul tercapai; konfirmasi kesinambungan kepemilikan masih diperlukan.'
            : `Syarat hitung terpenuhi. Estimasi zakat 2,5%: ${rp(result.zakat)}.`;
    const timeCalculated = new Date().toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Jakarta' });
    const hijriLabel = (parts) => parts ? `${parts.day}/${parts.month}/${parts.year} H (perkiraan Umm al-Qura)` : 'Tidak tersedia';
    output.innerHTML = `<table class="tbl">
      <tr><td>Kas + rekening usaha</td><td class="num">${rp(parsedValues['z-kas'] + parsedValues['z-bank'])}</td></tr>
      <tr><td>Nilai pasar persediaan</td><td class="num">${rp(parsedValues['z-persediaan'])}</td></tr>
      <tr><td>Keuntungan belum tercakup</td><td class="num">${rp(parsedValues['z-keuntungan'])}</td></tr>
      <tr><td>Simpanan/harta perdagangan lain</td><td class="num">${rp(parsedValues['z-harta-lain'])}</td></tr>
      <tr><td>Piutang diperkirakan tertagih</td><td class="num">${rp(parsedValues['z-piutang'])}</td></tr>
      <tr><td>Total harta yang dihitung</td><td class="num">${rp(result.totalHarta)}</td></tr>
      <tr><td>Utang jatuh tempo yang dikurangkan</td><td class="num">− ${rp(parsedValues['z-utang'])}</td></tr>
      <tr><td>Harta bersih sebelum batas minimum</td><td class="num">${rp(result.hartaBersihSebelumBatas)}</td></tr>
      <tr><td>Dasar zakat (minimum Rp0)</td><td class="num">${rp(result.bersih)}</td></tr>
      <tr><td>Piutang bermasalah (tidak dihitung)</td><td class="num">${rp(parsedValues['z-piutang-macet'])}</td></tr>
      <tr><td>Utang belum jatuh tempo (tidak dikurangkan)</td><td class="num">${rp(parsedValues['z-utang-lain'])}</td></tr>
      <tr><td>Harga emas manual per gram</td><td class="num">${validGoldReference ? rp(parsedValues['z-emas']) : 'Belum tersedia'}</td></tr>
      <tr><td>Nisab (85 × harga emas)</td><td class="num">${validGoldReference ? rp(result.nisab) : 'Belum tersedia'}</td></tr>
      <tr><td>Status nisab</td><td class="num">${complete ? result.capaiNisab ? 'Tercapai' : 'Belum tercapai' : 'Belum dapat ditentukan'}</td></tr>
      <tr><td>Tanggal haul Hijriah</td><td class="num">${hijriLabel(hijriStart)} → ${hijriLabel(hijriEnd)}</td></tr>
      <tr><td>Status haul</td><td class="num">${!startDateValid || !calculationDateValid ? 'Perlu data/konfirmasi' : !calendarAvailable ? 'Perlu verifikasi kalender' : !elapsedHijriYear ? 'Belum satu tahun Hijriah' : haulConfirmed ? 'Tercapai dan dikonfirmasi' : 'Perlu konfirmasi kesinambungan'}</td></tr>
      <tr><td>Kadar zakat</td><td class="num">2,5% (1/40)</td></tr>
      <tr><td>Estimasi zakat</td><td class="num"><b>${complete && result.wajib ? rp(result.zakat) : 'Belum dapat ditetapkan'}</b></td></tr>
    </table>
    <p><b>${esc(status)}</b></p>
    <p class="muted small">Substitusi: (${rp(parsedValues['z-kas'])} + ${rp(parsedValues['z-bank'])} + ${rp(parsedValues['z-persediaan'])} + ${rp(parsedValues['z-keuntungan'])} + ${rp(parsedValues['z-harta-lain'])} + ${rp(parsedValues['z-piutang'])} − ${rp(parsedValues['z-utang'])}) = ${rp(result.hartaBersihSebelumBatas)}; dasar zakat = maksimum Rp0 atau nilai tersebut. Nisab = 85 × harga emas/gram. Jika nisab dan haul terkonfirmasi: dasar zakat × 2,5%.</p>
    ${validGoldReference ? `<p class="muted small">Acuan harga emas manual: ${esc(source)} · tanggal ${esc(goldDate)}. Belum diverifikasi/diperbarui otomatis.</p>` : ''}
    <p class="muted small">Dihitung ${esc(timeCalculated)} WIB. Ini hasil kalkulasi, bukan bukti atau status pembayaran.</p>
    ${warning.length ? `<ul class="plain err">${warning.map((message) => `<li>${esc(message)}</li>`).join('')}</ul>` : ''}
    <button class="btn" data-act="save-zakat" ${complete ? '' : 'disabled'}>Simpan perhitungan</button>`;
    S.lastZakat = complete ? {
      namaUsaha: businessName, jenisUsaha: businessType, tanggal: date, waktuHitung: new Date().toISOString(),
      komponen: parsedValues, totalHarta: result.totalHarta, utangDikurangkan: parsedValues['z-utang'],
      hartaBersihSebelumBatas: result.hartaBersihSebelumBatas, bersih: result.bersih,
      nisab: result.nisab, capaiNisab: result.capaiNisab, haul, haulDikonfirmasi: haulConfirmed,
      wajib: result.wajib, zakat: result.zakat, hargaEmas: parsedValues['z-emas'], sumber: source, tanggalEmas: goldDate,
      metodeHargaEmas: 'manual',
    } : null;
  };
  let saveTimer;
  const scheduleSave = () => {
    const values = Object.fromEntries(fields.map(([id, key]) => {
      const input = $('#' + id);
      return [key, input.type === 'checkbox' ? input.checked : input.value === '' ? '' : input.type === 'number' ? Number(input.value) : input.value];
    }));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => setCfgMany(values).catch((error) => {
      console.error('Zakat inputs could not be saved', error);
      toast('Gagal menyimpan input zakat: ' + error.message, 'err');
    }), 350);
  };
  for (const [id] of fields) {
    const input = $('#' + id);
    input.addEventListener(input.type === 'checkbox' || input.tagName === 'SELECT' ? 'change' : 'input', () => { calculate(); scheduleSave(); });
  }
  calculate();
}

async function saveZakatCalculation() {
  if (!S.lastZakat) return toast('Lengkapi data perhitungan zakat terlebih dahulu.', 'err');
  await setCfg('zakatLastCalculation', {
    ...S.lastZakat,
    waktuSimpan: new Date().toISOString(),
  });
  toast('Perhitungan zakat tersimpan di penyimpanan terenkripsi.');
  render();
}

/* ============ Menu dan pengaturan ============ */
function vMenu() {
  const items = [['belanja', 'Belanja barang', 'Catat barang masuk'], ['pengeluaran', 'Pengeluaran', 'Biaya usaha dan uang pribadi'], ['laporan', 'Laporan', 'Laba rugi, grafik, ekspor'], ['zakat', 'Zakat usaha', 'Buka layanan Lazismu'], ['pengaturan', 'Pengaturan', 'Akun, asisten, sinkronisasi, cadangan']];
  return `<ul class="menu">${items.map(([k, t, s]) => `<li><a href="#/${k}"><b>${t}</b><small>${s}</small></a></li>`).join('')}</ul>
    ${OWNER() ? '<section class="card"><h2>Pengelolaan transaksi</h2><p class="muted small">Hapus seluruh riwayat penjualan, belanja barang, pengeluaran, penarikan pribadi, dan kasbon beserta pembayarannya. Produk, pelanggan, pengaturan toko, dan jumlah stok saat ini tetap dipertahankan.</p><button class="btn danger" data-act="clear-transactions">Hapus semua data transaksi</button></section>' : ''}`;
}
function vPengaturan() {
  return `  <section class="card"><h2>Akun toko</h2><p><b>${esc(S.account.email)}</b></p><p class="muted small">Peran: ${OWNER() ? 'Pemilik' : 'Asisten'} · Nama toko: ${esc(S.account.storeName)}</p>
    ${OWNER() ? `<label class="field"><span>Nama toko</span><input id="s-toko" value="${esc(S.cfg.toko || '')}"></label>
      <label class="field"><span>Nama pemilik</span><input id="s-pemilik" value="${esc(S.cfg.pemilik || '')}"></label>
      <label class="field"><span>Perkiraan waktu pengiriman barang (hari)</span><input id="s-lead" type="number" min="1" max="14" value="${esc(S.cfg.leadDays || 2)}"><small>Digunakan untuk memperkirakan kebutuhan pengisian stok.</small></label>
      <button class="btn primary" data-act="saveprofile">Simpan profil</button>` : '<p class="muted">Pemilik mengelola profil toko, laporan dan akses anggota.</p>'}</section>
  <section class="card"><h2>Account Recovery Code</h2><p class="muted small">Buat kode sekali pakai untuk mengatur ulang kata sandi akun tanpa email. Kode berlaku satu tahun dan kode sebelumnya langsung tidak berlaku. Kode ini berbeda dari Kunci Pemulihan Data toko.</p><button class="btn" data-act="create-account-recovery">Buat kode pemulihan akun</button></section>
  <section class="card"><h2>Rekening transfer</h2><p class="muted small">Informasi rekening ini ditampilkan kepada kasir dan pelanggan saat metode transfer dipilih. Pembayaran tetap perlu diperiksa secara manual.</p>${transferAccountDetails()}</section>
  ${OWNER() ? `<section class="card"><h2>QRIS toko</h2><p class="muted small">Unggah kode QRIS statis milik toko. Berkas utama disimpan secara privat di Supabase Storage, sedangkan salinan offline disimpan dalam penyimpanan toko terenkripsi. Pembayaran tidak diverifikasi secara otomatis.</p>
    ${S.qrisStorageError ? `<p class="err">Penyimpanan QRIS belum tersedia: ${esc(S.qrisStorageError)}. Pastikan migrasi penyimpanan QRIS telah dijalankan dan koneksi Supabase tersedia.</p>` : ''}
    <p class="qris-state">${S.cfg.qrisImage ? '<span class="chip ok">QRIS tersedia</span>' : '<span class="chip warn">Belum dikonfigurasi</span>'}</p>
    ${S.cfg.qrisImage ? `<img class="qris-preview" src="${esc(S.cfg.qrisImage)}" alt="Pratinjau QRIS toko"><div class="row wrap"><label class="btn">Ganti gambar<input id="qris-file" type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" hidden></label><button class="btn danger" data-act="delete-qris">Hapus QRIS</button></div>` : `<label class="btn">Pilih gambar QRIS<input id="qris-file" type="file" accept="image/png,image/jpeg,.png,.jpg,.jpeg" hidden></label>`}
      ${S.qrisPreview ? `<div class="qris-upload-preview"><p class="muted small">Pratinjau gambar yang belum disimpan:</p><img class="qris-preview" src="${esc(S.qrisPreview)}" alt="Pratinjau QRIS baru"><div class="row wrap"><button class="btn primary" data-act="save-qris">Simpan QRIS</button><button class="btn ghost" data-act="cancel-qris-preview">Batal</button></div></div>` : ''}
    <p class="muted small">Format PNG atau JPEG, maksimal 1 MB. Pastikan gambar yang diunggah adalah QRIS toko dan dapat dipindai.</p></section>
    <section class="card"><h2>Undang asisten</h2><p class="muted small">Buat kode undangan yang hanya dapat digunakan sekali dan berlaku tujuh hari. Berikan kode secara langsung melalui saluran aman; setelah asisten membuat akun, bagikan Kunci Pemulihan Data secara terpisah.</p>
    <form id="invite-form" class="row wrap" autocomplete="off"><button class="btn primary" type="submit">Buat kode undangan</button></form><button class="btn" data-act="manage-assistants">Kelola asisten</button></section>
    <section class="card"><h2>Kunci pemulihan</h2><p class="muted small">Buat kunci pemulihan baru jika kunci sebelumnya hilang. Kunci lama tidak berlaku setelah diganti. Simpan kunci baru sebelum membagikannya kepada asisten.</p><button class="btn" data-act="rotate-recovery">Buat kunci pemulihan baru</button></section>` : ''}
  <section class="card"><h2>Sinkronisasi</h2><p class="muted small">Perubahan dienkripsi sebelum dikirim. Saat offline, data tetap tersimpan dalam keadaan terenkripsi di perangkat dan akan disinkronkan saat koneksi tersedia.</p><button class="btn" data-act="sync">Sinkronkan sekarang</button></section>
  ${OWNER() ? `<section class="card"><h2>Cadangan terenkripsi</h2><p class="muted small">Berkas cadangan tidak memuat data dalam bentuk terbuka. Gunakan kata sandi akun untuk mengenkripsi dan memulihkan cadangan.</p>
    <div class="row wrap"><button class="btn primary" data-act="backup">Unduh cadangan</button><label class="btn">Pulihkan cadangan<input id="restore" type="file" accept="application/json,.json" hidden></label></div></section>` : ''}
  ${OWNER() ? `<section class="card"><h2>Penghapusan data</h2><div class="row wrap"><button class="btn danger" data-act="reset">Hapus semua data toko</button></div></section>` : ''}
  <section class="card"><button class="btn danger" data-act="logout">Keluar dari akun</button></section>
  <p class="muted small center">WarungPintar 2.0 · Data dienkripsi dengan AES-GCM dan kunci akun</p>`;
}

/* ============ Aksi ============ */
const A = {
  add: (d) => addToCart(d.id),
  inc: (d) => addToCart(d.id),
  dec: (d) => { const c = S.cart.find((x) => x.id === d.id); if (!c) return; if (--c.qty <= 0) S.cart = S.cart.filter((x) => x !== c); renderCart(); },
  clearcart: () => { S.cart = []; renderCart(); },
  metode: async (d) => {
    S.metode = d.m;
    if (d.m === 'kasbon' && S.custId) await fetchSmartKasbonQuote(S.custId, true);
    else renderCart();
  },
  cash: (d) => { S.terima = d.v; renderCart(); },
  checkout,
  'more-recent-sales': () => { S.recentSalesLimit += 20; renderRecentSales(); },
  'open-receipt': (d) => {
    const sale = S.sales.find((item) => item.id === d.id);
    if (!sale) return toast('Transaksi tidak ditemukan pada data toko ini.', 'err');
    showReceipt(sale);
  },
  'confirm-qris': async (d) => {
    const sale = S.sales.find((item) => item.id === d.id);
    if (!sale || sale.metode !== 'qris' || sale.statusPembayaran !== 'menunggu_konfirmasi') {
      return toast('Transaksi QRIS tidak lagi menunggu konfirmasi.', 'err');
    }
    const dialog = $('#dlg');
    if (dialog.open) dialog.close();
    const restorePendingRow = await animatePendingQrisRemoval(sale.id);
    const updated = { ...sale, statusPembayaran: 'berhasil', dibayarPada: new Date().toISOString(), diverifikasiOleh: S.account.email };
    try {
      await db.put('sales', updated);
    } catch (error) {
      restorePendingRow();
      throw error;
    }
    S.sales = S.sales.map((item) => item.id === updated.id ? updated : item);
    render();
    showConfirmedQrisInRecentSales(updated.id);
    toast('Pembayaran QRIS dikonfirmasi secara manual.');
  },
  'cancel-qris': async (d) => {
    const sale = S.sales.find((item) => item.id === d.id);
    if (!sale || sale.metode !== 'qris' || sale.statusPembayaran !== 'menunggu_konfirmasi') {
      return toast('Transaksi QRIS tidak lagi menunggu konfirmasi.', 'err');
    }
    const canceled = { ...sale, statusPembayaran: 'dibatalkan', dibatalkanPada: new Date().toISOString() };
    await db.atomic(['sales', 'products'], (store) => {
      store('sales').put(canceled);
      for (const item of sale.items) db.adjustStock(store, item.productId, item.qty);
    });
    await load();
    render();
    showReceipt(canceled);
    toast('Transaksi dibatalkan dan stok dikembalikan.');
  },
  'receipt-pdf': async (d) => {
    const sale = S.sales.find((item) => item.id === d.id);
    if (!sale) return toast('Transaksi tidak ditemukan.', 'err');
    const file = await receiptPdf(sale, S.cfg);
    downloadFile(file.name, file.type, file);
    toast('PDF struk berhasil dibuat dan diunduh.');
  },
  'receipt-jpg': async (d) => {
    const sale = S.sales.find((item) => item.id === d.id);
    if (!sale) return toast('Transaksi tidak ditemukan.', 'err');
    const file = await receiptJpeg(sale, S.cfg);
    downloadFile(file.name, file.type, file);
    toast('JPG struk berhasil dibuat dan diunduh.');
  },
  'share-receipt': async (d) => {
    const sale = S.sales.find((item) => item.id === d.id);
    if (!sale) return toast('Transaksi tidak ditemukan.', 'err');
    const file = d.format === 'jpg' ? await receiptJpeg(sale, S.cfg) : await receiptPdf(sale, S.cfg);
    if (navigator.share && navigator.canShare?.({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: `Struk ${sale.id}`, text: L.receiptText(sale, S.cfg.toko).replace(/\*/g, '') });
      } catch (error) {
        if (error.name === 'AbortError') return;
        throw error;
      }
      return;
    }
    downloadFile(file.name, file.type, file);
    toast('Berbagi file tidak didukung browser ini. File diunduh; buka WhatsApp dan lampirkan secara manual.');
  },
  'save-qris': async () => {
    if (!OWNER()) return toast('Hanya pemilik yang dapat mengatur QRIS toko.', 'err');
    if (!S.qrisPreview || !S.qrisFile) return toast('Pilih dan pratinjau gambar QRIS terlebih dahulu.', 'err');
    if (!navigator.onLine) return toast('Koneksi internet diperlukan untuk mengunggah QRIS ke penyimpanan toko.', 'err');
    await supabase.uploadStoreQris(S.account.storeId, S.qrisFile);
    await setCfg('qrisImage', S.qrisPreview);
    S.qrisPreview = ''; S.qrisFile = null; S.qrisStorageError = '';
    render();
    toast('QRIS toko disimpan di penyimpanan privat dan salinan terenkripsi.');
  },
  'transfer-account': async () => {
    if (!OWNER()) return toast('Hanya pemilik yang dapat mengatur rekening transfer toko.', 'err');
    const current = S.cfg.transferAccount || {};
    const values = await formModal({
      title: current.accountNumber ? 'Ubah rekening transfer' : 'Tambah rekening transfer',
      submit: 'Simpan rekening',
      fields: [
        { name: 'bank', label: 'Nama bank', type: 'select', required: true, value: current.bank || 'bri', options: BANKS.map((bank) => [bank.id, bank.name]), hint: 'Pilih bank untuk menampilkan logo yang sesuai.' },
        { name: 'accountNumber', label: 'Nomor rekening', required: true, value: current.accountNumber || '', placeholder: 'Masukkan nomor rekening' },
        { name: 'accountName', label: 'Nama pemilik rekening', required: true, value: current.accountName || '', placeholder: 'Sesuai nama pada rekening' },
      ],
      validate: (formValues) => {
        const digits = formValues.accountNumber.replace(/\D/g, '');
        return digits.length < 5 || digits.length > 20
          ? 'Nomor rekening harus berisi 5 sampai 20 angka.'
          : !BANKS.some((bank) => bank.id === formValues.bank)
            ? 'Pilih bank yang tersedia.'
            : null;
      },
    });
    if (!values) return;
    const accountNumber = values.accountNumber.replace(/\D/g, '');
    await setCfg('transferAccount', {
      bank: values.bank,
      accountNumber,
      accountName: values.accountName.trim(),
    });
    toast('Rekening transfer toko disimpan.');
    render();
  },
  'delete-transfer-account': async () => {
    if (!OWNER()) return toast('Hanya pemilik yang dapat menghapus rekening transfer toko.', 'err');
    if (!(await confirmModal('Hapus rekening transfer?', 'Hapus rekening'))) return;
    await db.del('settings', 'transferAccount');
    delete S.cfg.transferAccount;
    toast('Rekening transfer toko dihapus.');
    render();
  },
  'cancel-qris-preview': () => { S.qrisPreview = ''; S.qrisFile = null; render(); },
  'delete-qris': async () => {
    if (!OWNER()) return toast('Hanya pemilik yang dapat menghapus QRIS toko.', 'err');
    if (!(await confirmModal('Hapus QRIS toko?', 'Hapus QRIS', 'Kasir tidak dapat membuat transaksi QRIS baru sampai gambar QRIS disimpan kembali.'))) return;
    if (!navigator.onLine) return toast('Koneksi internet diperlukan untuk menghapus QRIS dari penyimpanan toko.', 'err');
    await supabase.deleteStoreQris(S.account.storeId);
    await setCfg('qrisImage', '');
    render();
    toast('QRIS toko dihapus.');
  },
  newcust: async () => { const c = await newCustomer(); if (c) { S.custId = c.id; await fetchSmartKasbonQuote(c.id, true); } },
  newcust2: async () => { if (await newCustomer()) { toast('Pelanggan ditambahkan.'); render(); } },
  addprod: () => productForm(null),
  editprod: (d) => productForm(S.products.find((p) => p.id === d.id)),
  delprod: async (d) => {
    const p = S.products.find((x) => x.id === d.id);
    if (!(await confirmModal(`Hapus ${p.nama}?`, 'Hapus', 'Riwayat penjualan tetap tersimpan.'))) return;
    await db.del('products', d.id); S.cart = S.cart.filter((c) => c.id !== d.id); toast('Produk dihapus.'); await refresh();
  },
  addpurchase: addPurchase,
  addexp: () => addMoney('expenses'),
  addwd: () => addMoney('withdrawals'),
  delmoney: async (d) => { if (await confirmModal('Hapus catatan ini?', 'Hapus')) { await db.del(d.kind, d.id); await refresh(); } },
  paydebt: (d) => payDebt(d.id),
  manualdebt: manualDebt,
  'smart-kasbon-refresh': () => fetchSmartKasbon(true),
  'save-zakat': saveZakatCalculation,
  togglelunas: () => { S.showLunas = !S.showLunas; render(); },
  csv: exportCSV,
  xlsx: exportXlsx,
  print: () => { document.body.classList.add('print-report'); setTimeout(() => window.print(), 50); },
  'print-receipt': () => { document.body.classList.add('print-receipt'); window.print(); document.body.classList.remove('print-receipt'); },
  saveprofile: async () => {
    const name = $('#s-toko').value.trim();
    if (!name) return toast('Nama toko wajib diisi.', 'err');
    await cloud.changeStoreName(name);
    S.account.storeName = name;
    await setCfg('toko', name); await setCfg('pemilik', $('#s-pemilik').value.trim());
    await setCfg('leadDays', Math.min(14, Math.max(1, Number($('#s-lead').value) || 2)));
    toast('Profil disimpan.'); render();
  },
  'auth-mode': (d) => { S.authMode = d.mode; S.authFlow = null; S.authMessage = ''; renderAuth(); },
  'offline-unlock': async () => {
    const password = $('#auth-form').elements.password.value;
    const recovery = $('#auth-form').elements.recovery.value.trim();
    if (!password) return renderAuth('Masukkan kata sandi akun untuk membuka penyimpanan offline.');
    try { await completeOffline(password, recovery); }
    catch (error) { renderAuth(error.message); }
  },
  forgot: () => beginPasswordReset(),
  logout: async () => {
    try {
      await cloud.disconnect();
    } finally {
      S.account = null; S.authFlow = null; S.cart = [];
      renderAuth('Anda sudah keluar. Data lokal tetap terenkripsi.');
    }
  },
  sync: async () => {
    const result = await cloud.syncNow();
    if (result.conflict) {
      const choice = await chooseDataSource(db.vaultSnapshot().data, result.data);
      if (choice) { await cloud.resolveSyncConflict(choice); await refresh(); }
      else toast('Konflik belum diselesaikan. Data pada perangkat dan server tetap tersimpan.', 'err');
    } else if (result.offline) toast('Mode luring. Perubahan tersimpan terenkripsi di perangkat dan akan disinkronkan saat koneksi tersedia.', 'err');
    else toast('Data berhasil disinkronkan.');
  },
  'manage-assistants': async () => {
    const result = await cloud.listAssistants();
    const list = result.assistants.length
      ? `<ul class="rows">${result.assistants.map((assistant) => `<li><span>${esc(assistant.email)}<small>Bergabung ${fmtDate(assistant.joined_at)}</small></span><button class="btn small danger" data-act="remove-assistant" data-id="${esc(assistant.user_id)}" data-email="${esc(assistant.email)}">Cabut akses</button></li>`).join('')}</ul>`
      : '<p class="muted">Belum ada asisten yang bergabung.</p>';
    const invites = result.pendingInvites.length
      ? `<h3>Kode undangan aktif</h3><ul class="rows">${result.pendingInvites.map((invite) => `<li><span>Belum digunakan<small>Berlaku sampai ${fmtDate(invite.expires_at)}</small></span><button class="btn small danger" data-act="revoke-assistant-invite" data-id="${esc(invite.id)}">Cabut kode</button></li>`).join('')}</ul>`
      : '<p class="muted">Tidak ada kode undangan aktif.</p>';
    openDialog(`<div class="dlg-body"><h2>Asisten toko</h2>${list}${invites}<div class="row end"><button class="btn ghost" data-close>Tutup</button></div></div>`);
  },
  'remove-assistant': async (data) => {
    $('#dlg').close();
    if (!(await confirmModal(`Cabut akses ${data.email}?`, 'Cabut akses', 'Asisten tidak dapat melakukan sinkronisasi lagi. Data yang sudah tersimpan di perangkatnya tidak dapat ditarik kembali saat offline.'))) return A['manage-assistants']();
    await cloud.removeAssistant(data.id);
    $('#dlg').close();
    toast('Akses asisten dicabut.');
    await A['manage-assistants']();
  },
  'revoke-assistant-invite': async (data) => {
    await cloud.revokeAssistantInvite(data.id);
    toast('Kode undangan dicabut.');
    $('#dlg').close();
    await A['manage-assistants']();
  },
  'create-account-recovery': async () => {
    await issueInitialAccountRecoveryCode();
  },
  'rotate-recovery': async () => {
    const code = await cloud.rotateRecoveryCode();
    if (await showRecoveryCode(code)) toast('Kunci pemulihan baru aktif. Bagikan kepada asisten melalui saluran yang aman.');
  },
  backup: async () => {
    const value = await formModal({ title: 'Enkripsi cadangan', note: 'Gunakan kata sandi akun untuk melindungi berkas. Kata sandi tidak disimpan bersama cadangan.', fields: [{ name: 'password', label: 'Kata sandi akun', type: 'password', required: true }] });
    if (!value) return;
    const backup = await encryptBackup(value.password, await db.exportAll());
    downloadFile(`warungpintar-cadangan-${L.ymd(new Date())}.json`, 'application/json', JSON.stringify(backup));
    toast('Cadangan terenkripsi diunduh.');
  },
  reset: async () => {
    if (!(await confirmModal('Hapus semua data toko?', 'Hapus semua', 'Produk, transaksi, kasbon, dan pengaturan toko akan dihapus dari server dan perangkat.'))) return;
    if (S.smartKasbonMutationInProgress || S.processingDebtIds.size || S.checkoutInProgress) {
      throw new Error('Transaksi Smart Kasbon lain sedang diproses.');
    }
    S.smartKasbonMutationInProgress = true;
    try {
      await db.wipe();
      await setCfg('toko', S.account.storeName);
      await setCfg('smartKasbonResetPending', true);
      await setCfg('smartKasbonClearPending', false);
      await setCfg('smartKasbonBootstrapDone', false);
      S.cart = [];
      await refresh();
      if (navigator.onLine) {
        await fetchSmartKasbon(true);
        if (S.cfg.smartKasbonResetPending) {
          toast('Data lokal telah dihapus, tetapi reset Smart Kasbon server belum selesai. Buka halaman Kasbon saat koneksi tersedia untuk mencoba kembali.', 'err');
        } else if (S.smartKasbonError) {
          toast('Data lokal dan kebijakan Smart Kasbon telah direset, tetapi dashboard belum berhasil dimuat: ' + S.smartKasbonError, 'err');
        } else {
          toast('Semua data dihapus. Kebijakan Smart Kasbon perlu diatur kembali.');
        }
      } else {
        toast('Data lokal dihapus. Kebijakan dan riwayat Smart Kasbon server akan direset saat koneksi tersedia.');
      }
    } finally {
      S.smartKasbonMutationInProgress = false;
    }
  },
  'clear-transactions': async () => {
    if (!(await confirmModal(
      'Hapus semua data transaksi?',
      'Hapus transaksi',
      'Riwayat penjualan, belanja barang, pengeluaran, penarikan pribadi, kasbon, dan pembayarannya akan dihapus. Produk, pelanggan, pengaturan toko, serta jumlah stok saat ini tidak berubah. Catatan Smart Kasbon di server akan ditandai batal saat koneksi tersedia. Tindakan ini tidak dapat dibatalkan.',
    ))) return;
    if (S.smartKasbonMutationInProgress || S.processingDebtIds.size || S.checkoutInProgress) {
      throw new Error('Transaksi Smart Kasbon lain sedang diproses.');
    }
    S.smartKasbonMutationInProgress = true;
    try {
      await db.clearTransactions();
      await setCfg('smartKasbonClearPending', true);
      S.cart = [];
      await refresh();
      if (navigator.onLine) {
        await fetchSmartKasbon(true);
        if (S.cfg.smartKasbonClearPending) {
          toast('Data lokal telah dihapus, tetapi riwayat Smart Kasbon di server belum dibersihkan. Buka halaman Kasbon saat koneksi tersedia untuk mencoba kembali.', 'err');
        } else if (S.smartKasbonError) {
          toast('Data transaksi dan riwayat Smart Kasbon telah dibersihkan, tetapi dashboard belum berhasil dimuat: ' + S.smartKasbonError, 'err');
        } else {
          toast('Semua data transaksi telah dihapus. Produk dan jumlah stok tetap dipertahankan.');
        }
      } else {
        toast('Data lokal telah dihapus. Riwayat Smart Kasbon di server akan dibersihkan saat koneksi tersedia.');
      }
    } finally {
      S.smartKasbonMutationInProgress = false;
    }
  },
  'copy-recovery': async () => {
    await navigator.clipboard.writeText(S.recoveryCode);
    toast('Kunci pemulihan disalin ke papan klip.');
  },
  'download-recovery': () => downloadFile('warungpintar-kunci-pemulihan.txt', 'text/plain;charset=utf-8', `Kunci pemulihan WarungPintar\n\n${S.recoveryCode}\n\nSimpan dengan aman. Siapa pun yang memiliki kunci ini dan akses akun dapat membuka data toko.\n`),
  'confirm-recovery': () => { S.recoveryDialogDone?.(); $('#dlg').close(); },
  'copy-one-time-code': async () => {
    if (!S.oneTimeCode) throw new Error('Kode sekali pakai tidak tersedia.');
    await navigator.clipboard.writeText(S.oneTimeCode.code);
    toast('Kode sekali pakai disalin ke papan klip.');
  },
  'download-one-time-code': () => {
    if (!S.oneTimeCode) throw new Error('Kode sekali pakai tidak tersedia.');
    downloadFile(S.oneTimeCode.filename, 'text/plain;charset=utf-8', `${S.oneTimeCode.title}\n\n${S.oneTimeCode.code}\n\nSimpan secara aman. Kode hanya ditampilkan sekali.\n`);
  },
  'confirm-one-time-code': () => {
    S.oneTimeCodeDone?.();
    S.oneTimeCodeDone = null;
    S.oneTimeCode = null;
    const dialog = $('#dlg');
    if (dialog.open) dialog.close();
  },
  'choose-local': () => S.dataSourceDone?.('local'),
  'choose-cloud': () => S.dataSourceDone?.('cloud'),
};

const OWNER_ONLY_ACTIONS = new Set([
  'addprod', 'editprod', 'delprod', 'addpurchase', 'addexp', 'addwd', 'delmoney',
  'manualdebt', 'csv', 'xlsx', 'print', 'saveprofile',
  'save-qris', 'delete-qris', 'transfer-account', 'delete-transfer-account', 'manage-assistants', 'remove-assistant',
  'rotate-recovery', 'backup', 'reset', 'clear-transactions',
]);

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || !A[el.dataset.act]) return;
  e.preventDefault();
  if (el.disabled) return;
  el.disabled = true;
  if (OWNER_ONLY_ACTIONS.has(el.dataset.act) && !OWNER()) {
    return toast('Fungsi ini hanya tersedia untuk pemilik toko.', 'err');
  }
  const message = el.dataset.act === 'offline-unlock' ? 'Sedang membuka data offline...'
    : el.dataset.act === 'logout' ? 'Sedang keluar...'
      : 'Sedang memproses...';
  withLoading(() => A[el.dataset.act](el.dataset, el), message)
    .catch((err) => { console.error(err); toast('Terjadi kesalahan: ' + err.message, 'err'); })
    .finally(() => { if (el.isConnected) el.disabled = false; });
});
document.addEventListener('submit', (e) => {
  if (e.target.id === 'auth-form') {
    e.preventDefault();
    const message = S.authMode === 'login' ? 'Sedang masuk dan membuka data...' : 'Sedang membuat akun...';
    withLoading(() => submitAuth(e.target), message)
      .catch((err) => { console.error(err); renderAuth(err.message); });
  } else if (e.target.id === 'invite-form') {
    e.preventDefault();
    withLoading(async () => {
      const result = await cloud.inviteAssistant();
      await showOneTimeCode({
        title: 'Simpan kode undangan asisten',
        description: 'Berikan kode kepada orang yang akan bergabung. Kode terikat ke toko ini, berlaku tujuh hari, dan hanya dapat digunakan sekali.',
        code: result.invitation_code,
        expiresAt: result.expires_at,
        filename: 'warungpintar-kode-undangan-asisten.txt',
      });
    }, 'Sedang membuat kode undangan...')
      .catch((err) => { console.error(err); toast('Gagal mengundang asisten: ' + err.message, 'err'); });
  }
});
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.matches?.('[data-cart-qty]')) updateCartQuantityInput(t);
  else if (t.id === 'q') { S.q = t.value; renderPlist(); }
  else if (t.id === 'pq') renderProdList(t.value);
  else if (t.id === 'jt') S.jt = t.value;
});
document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.matches?.('[data-cart-qty]')) updateCartQuantityInput(t, true);
  else if (t.id === 'custsel') {
    S.custId = t.value;
    if (S.metode === 'kasbon') void fetchSmartKasbonQuote(t.value, true);
  }
  else if (t.id === 'assistant-invite-timing') {
    const field = $('#assistant-invite-code-field');
    const input = field?.querySelector('input[name="assistantInviteCode"]');
    const enabled = t.value === 'now';
    if (field) field.hidden = !enabled;
    if (input) { input.disabled = !enabled; input.required = enabled; }
  }
  else if (t.id === 'rp') { S.rep.preset = t.value; render(); }
  else if (t.id === 'rf') { S.rep.from = t.value || S.rep.from; render(); }
  else if (t.id === 'rt') { S.rep.to = t.value || S.rep.to; render(); }
  else if (t.id === 'restore' && t.files[0]) {
    if (!OWNER()) {
      t.value = '';
      toast('Hanya pemilik yang dapat memulihkan cadangan toko.', 'err');
      return;
    }
    const file = t.files[0];
    let restoredLocally = false;
    withLoading(async () => {
      const text = await file.text();
      const backup = JSON.parse(text);
      let data = backup;
      if (backup.kdf === 'PBKDF2-SHA-256') {
        const credentials = await formModal({ title: 'Buka cadangan', fields: [{ name: 'password', label: 'Kata sandi yang digunakan saat membuat cadangan', type: 'password', required: true }] });
        if (!credentials) return;
        data = await decryptBackup(credentials.password, backup);
      } else if (await confirmModal('Pulihkan cadangan lama?', 'Pulihkan', 'Berkas versi lama tidak terenkripsi. Setelah dipulihkan, data akan disimpan dalam penyimpanan terenkripsi.')) {
        data = backup;
      } else return;
      if (!(await confirmModal('Ganti data pada perangkat dan server?', 'Pulihkan', 'Data saat ini akan diganti dan perubahan akan disinkronkan ke server.'))) return;
      await db.importAll(data);
      await setCfg('smartKasbonClearPending', true);
      await setCfg('smartKasbonBootstrapDone', false);
      restoredLocally = true;
      await refresh();
      const result = await cloud.syncNow();
      toast(result.offline ? 'Cadangan dipulihkan di perangkat; sinkronisasi menunggu koneksi.' : 'Cadangan dipulihkan dan disinkronkan.');
    }, 'Sedang memulihkan cadangan...').catch((err) => {
      const message = restoredLocally
        ? 'Cadangan dipulihkan di perangkat, tetapi sinkronisasi ke server belum dipastikan: ' + err.message
        : 'Gagal memulihkan: ' + err.message;
      console.error('Backup restore failed', err);
      toast(message, 'err');
    }).finally(() => { t.value = ''; });
  }
  else if ((t.id === 'qris-file' || t.id === 'qris-file-cart') && t.files[0]) {
    const file = t.files[0];
    withLoading(() => previewQrisFile(file), 'Sedang memuat pratinjau QRIS...')
      .catch((error) => { console.error('QRIS upload preview failed', error); toast(error.message, 'err'); })
      .finally(() => { t.value = ''; });
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'q') {
    const code = e.target.value.trim();
    const p = code && S.products.find((x) => x.barcode === code);
    if (p) { addToCart(p.id); S.q = ''; e.target.value = ''; renderPlist(); }
  }
});

function netStatus() {
  const on = navigator.onLine;
  const el = $('#net');
  const offlineDataAvailable = cloud.hasOfflineAccount();
  el.textContent = on ? 'Daring' : 'Luring';
  el.className = 'chip ' + (on ? 'ok' : 'warn');
  el.title = on
    ? 'Koneksi internet tersedia.'
    : offlineDataAvailable
      ? 'Tidak ada koneksi internet. Data offline tersedia di perangkat ini.'
        : 'Tidak ada koneksi internet. Fitur masuk secara offline belum tersedia di perangkat ini.';
  el.setAttribute('aria-label', el.title);
  const sync = $('#sync');
  if (sync && S.account && !on) { sync.textContent = 'Luring — tersimpan terenkripsi'; sync.className = 'chip warn'; }
  if (!on) updateAccountStatus('offline', 'Tidak ada koneksi internet.', offlineDataAvailable
    ? 'Data lokal tetap tersimpan terenkripsi di perangkat dan akan disinkronkan saat online.'
    : 'Belum ada data offline yang tersedia pada perangkat ini.');
  else if (accountStatusState === 'offline') {
    updateAccountStatus(S.account ? 'syncing' : 'online', S.account
      ? 'Koneksi kembali tersedia. Memeriksa sinkronisasi.'
      : 'Koneksi internet tersedia.', S.account ? 'Menunggu pemeriksaan sinkronisasi.' : 'Belum ada akun yang masuk.');
  }
}
addEventListener('online', netStatus); addEventListener('offline', netStatus);

(async function init() {
  if (ENVIRONMENT === 'staging') {
    const badge = $('#environment');
    badge.hidden = false;
    badge.textContent = 'STAGING';
    badge.title = 'Koneksi menggunakan project Supabase staging.';
    badge.setAttribute('aria-label', 'Environment staging');
  }
  netStatus();
  if (S.checkoutInProgress || S.smartKasbonMutationInProgress || S.processingDebtIds.size) {
    return toast('Tunggu sampai transaksi kasbon atau pembayaran selesai sebelum keluar.', 'err');
  }
  try {
    if (navigator.storage?.persist) await navigator.storage.persist();
    const authState = await supabase.restoreSession();
    if (authState?.sessionExpired) {
      S.authEmail = '';
      renderAuth('Sesi lama sudah tidak berlaku karena akun sebelumnya telah dihapus atau dinonaktifkan. Masuk kembali menggunakan akun yang masih terdaftar, atau daftarkan akun Owner baru.');
      updateAccountStatus('error', 'Sesi lama tidak berlaku.', 'Token perangkat dibersihkan otomatis. Data lokal terenkripsi tidak dihapus.');
    } else if (authState?.user) {
      S.authEmail = authState.user.email || '';
      try {
        const account = await cloud.unlockRememberedDevice(authState.user.id);
        await activateAccount(account, { syncRemote: true, rememberDevice: false });
      } catch (error) {
        console.error('Automatic device unlock failed', error);
        renderAuth(`Sesi akun ditemukan, tetapi data perlu dibuka dengan kata sandi: ${error.message}`);
      }
    } else {
      renderAuth('');
    }
    netStatus();
    if ('serviceWorker' in navigator) {
      try {
        const registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' });
        const reloadMarker = 'warungpintar:controller-reload';
        if (sessionStorage.getItem(reloadMarker)) sessionStorage.removeItem(reloadMarker);
        else navigator.serviceWorker.addEventListener('controllerchange', () => {
          sessionStorage.setItem(reloadMarker, '1');
          location.reload();
        }, { once: true });
        await registration.update();
      } catch (error) {
        console.error('PWA cache update check failed', error);
      }
    }
  } catch (err) {
    console.error(err);
    netStatus();
    try {
      const account = await cloud.unlockRememberedDevice();
      await activateAccount(account, { rememberDevice: false });
      toast('Aplikasi dibuka menggunakan sesi tersimpan di perangkat. Koneksi internet diperlukan untuk menyinkronkan data.', 'err');
    } catch (offlineError) {
      console.error('Remembered-device offline unlock failed', offlineError);
      renderAuth(`Supabase tidak dapat dihubungi: ${err.message}. Periksa koneksi internet dan konfigurasi proyek.`);
    }
  } finally {
    document.body.classList.add('app-ready');
  }
})();
const SEARCH_CLEAR_SELECTOR = 'input[type="search"], input[role="combobox"][aria-autocomplete="list"]';

function updateSearchClearButton(input) {
  const wrapper = input.closest('.search-input-wrap');
  const button = wrapper?.querySelector('.search-clear-btn');
  if (button) button.hidden = !input.value;
}

function enhanceSearchClearControls(root = document) {
  const inputs = [];
  if (root.nodeType === 1 && root.matches?.(SEARCH_CLEAR_SELECTOR)) inputs.push(root);
  root.querySelectorAll?.(SEARCH_CLEAR_SELECTOR).forEach((input) => inputs.push(input));

  for (const input of inputs) {
    if (input.closest('.search-input-wrap')) {
      updateSearchClearButton(input);
      continue;
    }
    if (!input.parentNode) continue;

    const wrapper = document.createElement('span');
    wrapper.className = 'search-input-wrap';
    input.parentNode.insertBefore(wrapper, input);
    wrapper.appendChild(input);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'search-clear-btn';
    button.setAttribute('aria-label', 'Hapus kata pencarian');
    button.title = 'Hapus pencarian';
    button.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false"><path d="M18 6 6 18M6 6l12 12" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>';
    button.hidden = !input.value;
    wrapper.appendChild(button);
  }
}

document.addEventListener('click', (event) => {
  const button = event.target.closest?.('.search-clear-btn');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  const input = button.closest('.search-input-wrap')?.querySelector(SEARCH_CLEAR_SELECTOR);
  if (!input) return;
  input.value = '';
  updateSearchClearButton(input);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.focus();
});

document.addEventListener('input', (event) => {
  const input = event.target;
  if (input.matches?.(SEARCH_CLEAR_SELECTOR)) updateSearchClearButton(input);
});

enhanceSearchClearControls();
const searchClearObserver = new MutationObserver((records) => {
  for (const record of records) {
    for (const node of record.addedNodes) {
      if (node.nodeType === 1) enhanceSearchClearControls(node);
    }
  }
});
searchClearObserver.observe(document.body, { childList: true, subtree: true });

window.addEventListener('afterprint', () => document.body.classList.remove('print-report'));
