create table public.qris_invoices (
  order_id uuid primary key default gen_random_uuid(),
  store_id uuid not null references public.stores(id) on delete cascade,
  sale_id uuid not null,
  amount bigint not null check (amount between 1 and 9007199254740991),
  environment text not null check (environment in ('sandbox', 'production')),
  state text not null default 'pending' check (state in ('pending', 'paid', 'closed')),
  transaction_id text unique,
  qr_path text,
  checked_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz not null default now(),
  unique (store_id, sale_id)
);

alter table public.qris_invoices enable row level security;
revoke all on public.qris_invoices from public, anon, authenticated;
grant select, insert, update on public.qris_invoices to service_role;
