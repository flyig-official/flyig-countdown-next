-- Flyig Founding Access — Additive, Non-Destructive Supabase Migration 0002
-- Purpose: Finalize Founding verification & pending->verified promotion when
-- temporary OTP challenges are stored in Redis rather than otp_challenges.
--
-- SAFETY GUARANTEES:
--   * Does NOT drop or truncate any tables or rows.
--   * Preserves all existing founding_registrations (including pending rows).
--   * Never overwrites verified or redeemed registrations.
--   * Hardens SECURITY DEFINER search_path (pg_catalog, pg_temp).
--   * Rejects null/non-finite deadlines and rechecks clock_timestamp() after lock.
--   * Handles access_code_hash unique_violation consistently across INSERT & UPDATE.
--   * Preserves redeem_founding_code(...) and founding_redemptions compatibility.
--   * Review carefully before applying manually in Supabase SQL Editor.

create or replace function public.finalize_founding_verification(
  p_email_normalized text,
  p_email_display text,
  p_full_name text,
  p_access_code_hash text,
  p_access_code_last4 text,
  p_benefit_terms_version text,
  p_deadline timestamptz
)
returns table (
  result_code text,
  registration_id uuid,
  full_name text,
  email_display text,
  verified_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $$
declare
  v_reg public.founding_registrations%rowtype;
  v_now timestamptz;
  v_new_id uuid;
  v_constraint text;
begin
  -- Fail closed on null or non-finite deadlines (prevents NULL comparison bypass)
  if p_deadline is null or not pg_catalog.isfinite(p_deadline) then
    raise exception 'Invalid verification deadline parameter'
      using errcode = '22023';
  end if;

  if p_email_normalized is null or pg_catalog.btrim(p_email_normalized) = '' then
    raise exception 'Invalid email parameter'
      using errcode = '22023';
  end if;

  if p_email_display is null or pg_catalog.btrim(p_email_display) = '' then
    raise exception 'Invalid email_display parameter'
      using errcode = '22023';
  end if;

  if p_full_name is null or pg_catalog.btrim(p_full_name) = '' then
    raise exception 'Invalid full_name parameter'
      using errcode = '22023';
  end if;

  if p_access_code_hash is null or pg_catalog.btrim(p_access_code_hash) = '' then
    raise exception 'Invalid access_code_hash parameter'
      using errcode = '22023';
  end if;

  if p_access_code_last4 is null or pg_catalog.btrim(p_access_code_last4) = '' then
    raise exception 'Invalid access_code_last4 parameter'
      using errcode = '22023';
  end if;

  if p_benefit_terms_version is null or pg_catalog.btrim(p_benefit_terms_version) = '' then
    raise exception 'Invalid benefit_terms_version parameter'
      using errcode = '22023';
  end if;

  -- Fast pre-lock deadline check using actual database wall-clock time
  if pg_catalog.clock_timestamp() >= p_deadline then
    return query
      select 'DEADLINE_PASSED'::text, null::uuid, null::text, null::text, null::timestamptz;
    return;
  end if;

  -- Lock existing row (if any) to prevent concurrent verification races
  select *
    into v_reg
    from public.founding_registrations
   where email_normalized = p_email_normalized
   for update;

  if found then
    -- Recheck actual database wall-clock time after acquiring the row lock
    v_now := pg_catalog.clock_timestamp();
    if v_now >= p_deadline then
      return query
        select 'DEADLINE_PASSED'::text, null::uuid, null::text, null::text, null::timestamptz;
      return;
    end if;

    if v_reg.status in ('verified', 'redeemed') then
      return query
        select 'ALREADY_VERIFIED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, v_reg.verified_at;
      return;
    end if;

    -- Promote existing pending registration without losing id, occupation, phone, or created_at
    begin
      update public.founding_registrations
         set full_name = p_full_name,
             email_display = p_email_display,
             status = 'verified',
             verified_at = v_now,
             deadline_eligible = true,
             benefit_terms_version = p_benefit_terms_version,
             access_code_hash = p_access_code_hash,
             access_code_last4 = p_access_code_last4,
             access_code_issued_at = v_now
       where id = v_reg.id
         and status = 'pending';

      if not found then
        return query
          select 'ALREADY_VERIFIED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, v_reg.verified_at;
        return;
      end if;

      return query
        select 'VERIFIED'::text, v_reg.id, p_full_name, p_email_display, v_now;
      return;
    exception
      when unique_violation then
        get stacked diagnostics v_constraint = constraint_name;
        if v_constraint is not null and v_constraint like '%access_code_hash%' then
          return query
            select 'ACCESS_CODE_COLLISION'::text, null::uuid, null::text, null::text, null::timestamptz;
          return;
        end if;
        raise;
    end;
  end if;

  -- New user: insert verified registration directly after OTP verification
  v_now := pg_catalog.clock_timestamp();
  if v_now >= p_deadline then
    return query
      select 'DEADLINE_PASSED'::text, null::uuid, null::text, null::text, null::timestamptz;
    return;
  end if;

  begin
    insert into public.founding_registrations (
      email_normalized,
      email_display,
      full_name,
      status,
      verified_at,
      deadline_eligible,
      benefit_terms_version,
      access_code_hash,
      access_code_last4,
      access_code_issued_at
    ) values (
      p_email_normalized,
      p_email_display,
      p_full_name,
      'verified',
      v_now,
      true,
      p_benefit_terms_version,
      p_access_code_hash,
      p_access_code_last4,
      v_now
    )
    returning id into v_new_id;

    return query
      select 'VERIFIED'::text, v_new_id, p_full_name, p_email_display, v_now;
    return;
  exception
    when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;

      -- Return immediately if access_code_hash collided on INSERT
      if v_constraint is not null and v_constraint like '%access_code_hash%' then
        return query
          select 'ACCESS_CODE_COLLISION'::text, null::uuid, null::text, null::text, null::timestamptz;
        return;
      end if;

      -- Concurrent insert created the same email_normalized row first: lock & recheck clock
      select *
        into v_reg
        from public.founding_registrations
       where email_normalized = p_email_normalized
       for update;

      if found then
        v_now := pg_catalog.clock_timestamp();
        if v_now >= p_deadline then
          return query
            select 'DEADLINE_PASSED'::text, null::uuid, null::text, null::text, null::timestamptz;
          return;
        end if;

        if v_reg.status in ('verified', 'redeemed') then
          return query
            select 'ALREADY_VERIFIED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, v_reg.verified_at;
          return;
        end if;

        begin
          update public.founding_registrations
             set full_name = p_full_name,
                 email_display = p_email_display,
                 status = 'verified',
                 verified_at = v_now,
                 deadline_eligible = true,
                 benefit_terms_version = p_benefit_terms_version,
                 access_code_hash = p_access_code_hash,
                 access_code_last4 = p_access_code_last4,
                 access_code_issued_at = v_now
           where id = v_reg.id
             and status = 'pending';

          if not found then
            return query
              select 'ALREADY_VERIFIED'::text, v_reg.id, v_reg.full_name, v_reg.email_display, v_reg.verified_at;
            return;
          end if;

          return query
            select 'VERIFIED'::text, v_reg.id, p_full_name, p_email_display, v_now;
          return;
        exception
          when unique_violation then
            get stacked diagnostics v_constraint = constraint_name;
            if v_constraint is not null and v_constraint like '%access_code_hash%' then
              return query
                select 'ACCESS_CODE_COLLISION'::text, null::uuid, null::text, null::text, null::timestamptz;
              return;
            end if;
            raise;
        end;
      end if;

      raise;
  end;
end;
$$;

revoke all on function public.finalize_founding_verification(
  text, text, text, text, text, text, timestamptz
) from anon, authenticated, public;

grant execute on function public.finalize_founding_verification(
  text, text, text, text, text, text, timestamptz
) to service_role;
