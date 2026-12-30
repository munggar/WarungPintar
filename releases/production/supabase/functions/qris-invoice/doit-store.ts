import postgres from 'npm:postgres@3.4.7';

const sql = postgres(Deno.env.get('SUPABASE_DB_URL')!, {
  prepare: false, max: 1, idle_timeout: 10, connect_timeout: 5,
});

export async function getMerchant(storeId: string, environment = 'sandbox') {
  const [merchant] = await sql`select store_id, environment, merchant_id, kyc_status, onboarding_url
    from private.doit_merchants where store_id = ${storeId} and environment = ${environment}`;
  return merchant || null;
}

export async function saveMerchant(storeId: string, environment: string, merchant: {
  id: string; status?: string; onboarding_url?: string;
}) {
  const [saved] = await sql`insert into private.doit_merchants
    (store_id, environment, merchant_id, kyc_status, onboarding_url)
    values (${storeId}, ${environment}, ${merchant.id}, ${merchant.status || 'draft'}, ${merchant.onboarding_url || null})
    on conflict (store_id, environment) do update set
      merchant_id = excluded.merchant_id,
      kyc_status = excluded.kyc_status,
      onboarding_url = excluded.onboarding_url,
      updated_at = now()
    returning store_id, environment, merchant_id, kyc_status, onboarding_url`;
  return saved;
}

export async function getInvoice(storeId: string, saleId: string) {
  const [invoice] = await sql`select * from public.doit_qris_invoices
    where store_id = ${storeId} and sale_id = ${saleId}`;
  return invoice || null;
}

export async function createInvoice(storeId: string, saleId: string, merchantId: string, amount: number, environment: string) {
  await sql`insert into public.doit_qris_invoices (store_id, sale_id, merchant_id, amount, environment)
    values (${storeId}, ${saleId}, ${merchantId}, ${amount}, ${environment})
    on conflict (store_id, sale_id) do nothing`;
  const invoice = await getInvoice(storeId, saleId);
  if (!invoice || invoice.merchant_id !== merchantId || Number(invoice.amount) !== amount || invoice.environment !== environment) {
    throw new Error('Tagihan QRIS sudah dibuat dengan data yang berbeda.');
  }
  return invoice;
}

export async function updateInvoice(storeId: string, saleId: string, payment: {
  payment_id?: string; state?: string; qr_content?: string | null; hosted_url?: string; qr_created_at?: string;
  checked_at?: string; resolved_at?: string;
}) {
  const fields = {
    payment_id: payment.payment_id ?? null,
    state: payment.state ?? null,
    qr_content: payment.qr_content ?? null,
    hosted_url: payment.hosted_url ?? null,
    qr_created_at: payment.qr_created_at ?? null,
    checked_at: payment.checked_at ?? null,
    resolved_at: payment.resolved_at ?? null,
  };
  await sql`update public.doit_qris_invoices set
    payment_id = coalesce(${fields.payment_id}, payment_id),
    state = case when ${fields.state} = 'paid' then 'paid'
      when ${fields.state} in ('expired', 'failed') and state <> 'paid' then ${fields.state} else state end,
    qr_content = case when ${fields.state} is not null then ${fields.qr_content} else qr_content end,
    hosted_url = coalesce(${fields.hosted_url}, hosted_url),
    qr_created_at = coalesce(${fields.qr_created_at}::timestamptz, qr_created_at),
    checked_at = coalesce(${fields.checked_at}::timestamptz, now()),
    resolved_at = case when ${fields.state} = 'paid' then coalesce(${fields.resolved_at}::timestamptz, now())
      when ${fields.state} in ('expired', 'failed') and state <> 'paid' then coalesce(${fields.resolved_at}::timestamptz, now())
      else resolved_at end
    where store_id = ${storeId} and sale_id = ${saleId}`;
  return await getInvoice(storeId, saleId);
}

export async function findInvoiceByPayment(paymentId: string) {
  const [invoice] = await sql`select * from public.doit_qris_invoices where payment_id = ${paymentId}`;
  return invoice || null;
}

export async function findInvoiceByReference(saleId: string, merchantId: string) {
  const [invoice] = await sql`select * from public.doit_qris_invoices
    where sale_id = ${saleId} and merchant_id = ${merchantId}`;
  return invoice || null;
}

export async function getMerchantForEvent(merchantId: string) {
  const [merchant] = await sql`select store_id, environment, merchant_id, kyc_status
    from private.doit_merchants where merchant_id = ${merchantId}`;
  return merchant || null;
}

export async function updateMerchantStatus(merchantId: string, status: string) {
  await sql`update private.doit_merchants set kyc_status = ${status}, updated_at = now()
    where merchant_id = ${merchantId}`;
}
