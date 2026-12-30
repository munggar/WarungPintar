create table private.doit_merchants (
  store_id uuid not null references public.stores(id) on delete cascade,
  environment text not null check (environment in ('sandbox', 'live')),
  merchant_id text not null unique,
  kyc_status text not null default 'draft',
  onboarding_url text,
  updated_at timestamptz not null default now(),
  primary key (store_id, environment)
);
alter table private.doit_merchants enable row level security;
revoke all on private.doit_merchants from public, anon, authenticated, service_role;

create table public.doit_qris_invoices (
  id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  sale_id uuid not null,
  merchant_id text not null,
  payment_id text,
  amount bigint not null check (amount between 1 and 9007199254740991),
  environment text not null check (environment in ('sandbox', 'live')),
  state text not null default 'pending' check (state in ('pending', 'paid', 'expired', 'failed')),
  qr_content text,
  hosted_url text,
  qr_created_at timestamptz,
  checked_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (store_id, sale_id),
  unique (payment_id)
);
alter table public.doit_qris_invoices enable row level security;
revoke all on public.doit_qris_invoices from public, anon, authenticated;
grant select, insert, update on public.doit_qris_invoices to service_role;
