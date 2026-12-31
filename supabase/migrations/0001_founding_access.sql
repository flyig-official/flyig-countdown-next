-- Flyig Founding Access schema & atomic security RPCs
-- Execute via Supabase SQL Editor or Supabase CLI migrations.

create extension if not exists pgcrypto;

-- 1. Founding member registrations
create table if not exists public.founding_registrations (
  id uuid primary key default gen_random_uuid(),
  email_normalized text not null unique,
  email_display text not null,
  full_name text not null,
  occupation text,
  phone text,
  status text not null default 'pending'
    check (status in ('pending', 'verified', 'redeemed')),
  verified_at timestamptz,
  deadline_eligible boolean not null default false,
  benefit_terms_version text not null default 'v1-founding-fair-use',
  access_code_hash text unique,
  access_code_last4 text,
  access_code_issued_at timestamptz,
  email_delivery_status text not null default 'not_sent'
    check (email_delivery_status in ('not_sent', 'sent', 'failed')),
  email_delivery_provider text,
  email_delivery_error text,
  email_sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_founding_registrations_status
  on public.founding_registrations (status);

create index if not exists idx_founding_registrations_created_at
  on public.founding_registrations (created_at desc);

-- 2. Email OTP challenges (hashed at rest; never stores plaintext OTP)
create table if not exists public.otp_challenges (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null
    references public.founding_registrations(id) on delete cascade,
  email_normalized text not null,
  code_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  max_attempts integer not null default 5,
  consumed_at timestamptz,
  requested_ip_hash text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_otp_challenges_email_created
  on public.otp_challenges (email_normalized, created_at desc);

create index if not exists idx_otp_challenges_expires_at
  on public.otp_challenges (expires_at);

-- 3. Shared DB-backed sliding-window rate limits (safe across serverless/multi-instance)
create table if not exists public.rate_limit_events (
  id bigint generated always as identity primary key,
  scope text not null,
  key_hash text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_rate_limit_events_lookup
  on public.rate_limit_events (scope, key_hash, created_at desc);

-- 4. Single-use redemption audit table (one redemption max per registration)
create table if not exists public.founding_redemptions (
  id uuid primary key default gen_random_uuid(),
  registration_id uuid not null unique
    references public.founding_registrations(id) on delete restrict,
  verified_account_id text not null,
  verified_email_normalized text not null,
  redeemed_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb
);

create index if not exists idx_founding_redemptions_email
  on public.founding_redemptions (verified_email_normalized);

-- Automatic updated_at trigger
create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists trg_founding_registrations_updated_at on public.founding_registrations;
create trigger trg_founding_registrations_updated_at
  before update on public.founding_registrations
  for each row execute function public.set_updated_at();

-- Strict Row Level Security: deny all direct browser/anon/authenticated access.
-- Only server-side API routes using service_role may read/write these tables.
alter table public.founding_registrations enable row level security;
alter table public.otp_challenges enable row level security;
alter table public.rate_limit_events enable row level security;
alter table public.founding_redemptions enable row level security;

revoke all on public.founding_registrations from anon, authenticated;
revoke all on public.otp_challenges from anon, authenticated;
revoke all on public.rate_limit_events from anon, authenticated;
revoke all on public.founding_redemptions from anon, authenticated;

-- Atomic server-side OTP verification + single-use access code issuance
create or replace function public.verify_founding_otp(
  p_email_normalized text,
  p_otp_hash text,
  p_access_code_hash text,
  p_access_code_last4 text,
  p_deadline timestamptz
)
returns table (
  result_code text,
  registration_id uuid,
  full_name text,
  email_display text,
  attempts_remaining integer
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reg public.founding_registrations%rowtype;
  v_challenge public.otp_challenges%rowtype;
begin
  -- Enforce launch countdown deadline atomically inside Postgres
  if now() >= p_deadline then
    return query select 'DEADLINE_PASSED'::text, null::uuid, null::text, null::text, 0;
    return;
  end if;

  -- Row-lock the registration to eliminate concurrent double-issuance races
  select *
    into v_reg
    from public.founding_registrations
   where email_normalized = p_email_normalized
   for update;

  if not found then
    return query select 'NOT_FOUND'::text, null::uuid, null::text, null::text, 0;
    return;
  end if;

  if v_reg.status in ('verified', 'redeemed') then
    return query select 'ALREADY_VERIFIED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, 0;
    return;
  end if;

  -- Lock latest unconsumed challenge for this email
  select *
    into v_challenge
    from public.otp_challenges
   where registration_id = v_reg.id
     and consumed_at is null
   order by created_at desc
   limit 1
   for update;

  if not found then
    return query select 'OTP_MISSING'::text, v_reg.id, v_reg.full_name, v_reg.email_display, 0;
    return;
  end if;

  if v_challenge.expires_at <= now() then
    update public.otp_challenges
       set consumed_at = now()
     where id = v_challenge.id;
    return query select 'OTP_EXPIRED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, 0;
    return;
  end if;

  if v_challenge.attempts >= v_challenge.max_attempts then
    update public.otp_challenges
       set consumed_at = now()
     where id = v_challenge.id;
    return query select 'OTP_LOCKED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, 0;
    return;
  end if;

  -- Note: API layer already performs constant-time HMAC comparison where applicable;
  -- equality here compares two fixed-length 64-hex HMAC-SHA256 digests under row lock.
  if v_challenge.code_hash <> p_otp_hash then
    update public.otp_challenges
       set attempts = attempts + 1,
           consumed_at = case when attempts + 1 >= max_attempts then now() else null end
     where id = v_challenge.id;

    return query select
      case
        when v_challenge.attempts + 1 >= v_challenge.max_attempts then 'OTP_LOCKED'::text
        else 'OTP_INVALID'::text
      end,
      v_reg.id,
      v_reg.full_name,
      v_reg.email_display,
      greatest(0, v_challenge.max_attempts - (v_challenge.attempts + 1));
    return;
  end if;

  -- Consume this OTP challenge and invalidate any older unconsumed challenges
  update public.otp_challenges
     set consumed_at = now()
   where registration_id = v_reg.id
     and consumed_at is null;

  -- Mark registration verified, eligible, and bind unique access code hash
  update public.founding_registrations
     set status = 'verified',
         verified_at = now(),
         deadline_eligible = true,
         access_code_hash = p_access_code_hash,
         access_code_last4 = p_access_code_last4,
         access_code_issued_at = now()
   where id = v_reg.id;

  return query select 'VERIFIED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, 0;
end;
$$;

revoke all on function public.verify_founding_otp(text, text, text, text, timestamptz) from anon, authenticated, public;

-- Atomic single-use redemption restricted to the exact same verified account/email
create or replace function public.redeem_founding_code(
  p_access_code_hash text,
  p_verified_account_id text,
  p_verified_email_normalized text,
  p_metadata jsonb default '{}'::jsonb
)
returns table (
  result_code text,
  registration_id uuid,
  redeemed_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_reg public.founding_registrations%rowtype;
  v_redeemed_at timestamptz := now();
begin
  select *
    into v_reg
    from public.founding_registrations
   where access_code_hash = p_access_code_hash
   for update;

  if not found then
    return query select 'CODE_NOT_FOUND'::text, null::uuid, null::timestamptz;
    return;
  end if;

  if v_reg.email_normalized <> p_verified_email_normalized then
    return query select 'ACCOUNT_MISMATCH'::text, null::uuid, null::timestamptz;
    return;
  end if;

  if not v_reg.deadline_eligible then
    return query select 'NOT_ELIGIBLE'::text, v_reg.id, null::timestamptz;
    return;
  end if;

  if v_reg.status = 'redeemed' then
    return query select 'ALREADY_REDEEMED'::text, v_reg.id, null::timestamptz;
    return;
  end if;

  if v_reg.status <> 'verified' then
    return query select 'NOT_VERIFIED'::text, v_reg.id, null::timestamptz;
    return;
  end if;

  insert into public.founding_redemptions (
    registration_id,
    verified_account_id,
    verified_email_normalized,
    redeemed_at,
    metadata
  ) values (
    v_reg.id,
    p_verified_account_id,
    p_verified_email_normalized,
    v_redeemed_at,
    coalesce(p_metadata, '{}'::jsonb)
  );

  update public.founding_registrations
     set status = 'redeemed'
   where id = v_reg.id;

  return query select 'REDEEMED'::text, v_reg.id, v_redeemed_at;
end;
$$;

revoke all on function public.redeem_founding_code(text, text, text, jsonb) from anon, authenticated, public;

-- Retention cleanup helper (schedule via pg_cron or Supabase Edge Cron)
create or replace function public.cleanup_expired_founding_records()
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.rate_limit_events
   where created_at < now() - interval '24 hours';

  delete from public.otp_challenges
   where expires_at < now() - interval '24 hours'
      or (consumed_at is not null and consumed_at < now() - interval '24 hours');
end;
$$;

revoke all on function public.cleanup_expired_founding_records() from anon, authenticated, public;
