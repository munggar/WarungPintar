-- Run with database admin privileges. All synthetic records are rolled back.
begin;
do $$
declare
  owner_a uuid := gen_random_uuid(); owner_b uuid := gen_random_uuid();
  assistant uuid := gen_random_uuid(); unverified uuid := gen_random_uuid();
  store_a uuid; store_b uuid;
begin
  insert into auth.users(id, email, email_confirmed_at) values
    (owner_a, owner_a || '@audit.invalid', now()), (owner_b, owner_b || '@audit.invalid', now());
  select store_id into store_a from public.store_members where user_id = owner_a;
  select store_id into store_b from public.store_members where user_id = owner_b;
  insert into public.store_invites(store_id,email,invited_by) values (store_a, assistant || '@audit.invalid', owner_a);
  insert into auth.users(id,email) values (assistant, assistant || '@audit.invalid');
  if exists(select 1 from public.store_members where user_id = assistant) then raise exception 'Unverified invitation granted access'; end if;
  update auth.users set email_confirmed_at=now() where id=assistant;
  if not exists(select 1 from public.store_members where user_id=assistant and store_id=store_a and role='assistant') then raise exception 'Verified invitation failed'; end if;
  insert into auth.users(id,email) values(unverified,unverified || '@audit.invalid');
  if exists(select 1 from public.store_members where user_id=unverified) then raise exception 'Unverified signup granted access'; end if;
  insert into public.store_data(store_id,ciphertext,iv,recovery_salt,recovery_iv,recovery_wrapped_key,updated_by)
    values(store_a,'test','test','test','test','test',owner_a),(store_b,'test','test','test','test','test',owner_b);
  insert into public.key_envelopes(store_id,user_id,password_salt,password_iv,password_wrapped_key)
    values(store_a,owner_a,'test','test','test'),(store_a,assistant,'test','test','test'),(store_b,owner_b,'test','test','test');
  insert into storage.objects(bucket_id,name) values('store-qris',store_a || '/qris-image'),('store-qris',store_b || '/qris-image');
  perform set_config('test.store_a',store_a::text,true);
  perform set_config('test.store_b',store_b::text,true);
  perform set_config('test.assistant',assistant::text,true);
  perform set_config('request.jwt.claim.sub',owner_a::text,true);
end $$;
set local role authenticated;
do $$ begin
  if (select count(*) from public.stores) <> 1 then raise exception 'Tenant store isolation failed'; end if;
  if (select count(*) from public.store_data) <> 1 then raise exception 'Tenant data isolation failed'; end if;
  if (select count(*) from public.key_envelopes) <> 1 then raise exception 'Envelope user isolation failed'; end if;
  if (select count(*) from storage.objects where bucket_id='store-qris') <> 1 then raise exception 'QRIS tenant isolation failed'; end if;
  update public.stores set name='Audit renamed' where id=current_setting('test.store_a')::uuid;
  if not found then raise exception 'Owner rename failed'; end if;
  begin
    update public.stores set owner_id=gen_random_uuid() where id=current_setting('test.store_a')::uuid;
    raise exception 'Ownership transfer unexpectedly permitted';
  exception when insufficient_privilege then null; end;
  update public.store_data set revision=2, updated_by=auth.uid() where store_id=current_setting('test.store_b')::uuid;
  if found then raise exception 'Cross-tenant write permitted'; end if;
end $$;
reset role;
select set_config('request.jwt.claim.sub', current_setting('test.assistant'), true);
set local role authenticated;
do $$ begin
  if (select count(*) from public.key_envelopes) <> 1 then raise exception 'Assistant envelope isolation failed'; end if;
  update storage.objects set metadata='{}'::jsonb where bucket_id='store-qris' and name=current_setting('test.store_a') || '/qris-image';
  if found then raise exception 'Assistant modified QRIS'; end if;
  update public.stores set name='Unauthorized' where id=current_setting('test.store_a')::uuid;
  if found then raise exception 'Assistant renamed store'; end if;
  begin
    update public.store_data set revision=2, recovery_salt='changed',updated_by=auth.uid()
      where store_id=current_setting('test.store_a')::uuid;
    raise exception 'Assistant changed recovery metadata';
  exception when insufficient_privilege then null; end;
  update public.store_data set revision=2,ciphertext='new-test',updated_by=auth.uid()
    where store_id=current_setting('test.store_a')::uuid and revision=1;
  if not found then raise exception 'Assistant regular sync failed'; end if;
  update public.store_data set revision=2,ciphertext='stale',updated_by=auth.uid()
    where store_id=current_setting('test.store_a')::uuid and revision=1;
  if found then raise exception 'Stale revision update succeeded'; end if;
end $$;
reset role;
set local role anon;
do $$ begin
  begin
    perform 1 from public.store_data;
    raise exception 'Anonymous data access permitted';
  exception when insufficient_privilege then null; end;
end $$;
reset role;
rollback;
select 'PASS: tenant isolation, confirmed invitations, ownership, recovery metadata, revision, anonymous denial' as result;
