-- Migration: assistant_markers (issue #288)
-- Design of record: docs/superpowers/specs/2026-11-11-mcp-companion-design.md,
-- "Builder-check resolutions" R1.
--
-- Assistant invites and assistant accounts are marked and enforced here, in the
-- database, so the owner's approval step cannot be skipped:
--   * invites.kind: 'assistant' invites are refused by accept_invite, WITHOUT
--     being consumed.
--   * auth.users.raw_app_meta_data ->> 'kind' = 'assistant' marks an assistant
--     account. The owner sets it in the dashboard; users cannot edit app
--     metadata. Such a caller is refused by accept_invite and create_household,
--     so an assistant can never become an owner or a plain member.
--
-- EXPAND-ONLY (ADR 0015). The currently deployed app inserts invites without
-- `kind` and gets 'member'; no existing account carries the marker, so both
-- functions behave as before for every caller it has.

-- ===========================================================================
-- 1. invites.kind
-- ===========================================================================
alter table public.invites
  add column kind text not null default 'member'
    constraint invites_kind_check check (kind in ('member', 'assistant'));

-- ===========================================================================
-- 2. is_assistant_account() — is the CALLER an assistant account?
-- SECURITY DEFINER to read auth.users. Internal: only other definer functions
-- call it, so no API role may execute it. The roles are named (not just
-- PUBLIC) because a project's default privileges can grant them directly.
-- ===========================================================================
create function public.is_assistant_account()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from auth.users
    where id = (select auth.uid())
      and raw_app_meta_data ->> 'kind' = 'assistant'
  );
$$;

revoke all on function public.is_assistant_account()
  from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. create_household — as in 20260622223330_household_bootstrap.sql, plus the
-- assistant-account guard. `create or replace` keeps the existing grants.
-- ===========================================================================
create or replace function public.create_household(
  p_name text,
  p_display_name text
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_household_id uuid;
begin
  if v_uid is null then
    raise exception 'create_household: not authenticated'
      using errcode = '28000';
  end if;

  -- An assistant account never owns a household.
  if public.is_assistant_account() then
    raise exception 'create_household: not allowed for an assistant account'
      using errcode = '42501';
  end if;

  -- Enforce the single-household invariant with a clear error (the table also
  -- has unique(user_id), but we want a friendly message, not a raw 23505).
  if exists (select 1 from public.members where user_id = v_uid) then
    raise exception 'create_household: user already belongs to a household'
      using errcode = '23505';
  end if;

  -- The household. owner_id is the caller (never client-supplied).
  insert into public.households (name, owner_id)
  values (p_name, v_uid)
  returning id into v_household_id;

  -- The caller's OWNER member row in that household.
  insert into public.members (household_id, user_id, display_name, role)
  values (v_household_id, v_uid, p_display_name, 'owner');

  return v_household_id;
end;
$$;

-- ===========================================================================
-- 4. accept_invite — as in 20260622223330_household_bootstrap.sql, plus the
-- assistant-account and assistant-invite guards.
-- ===========================================================================
create or replace function public.accept_invite(
  p_token text,
  p_display_name text
)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_household_id uuid;
begin
  if v_uid is null then
    raise exception 'accept_invite: not authenticated'
      using errcode = '28000';
  end if;

  -- An assistant account joins only through owner approval, never as a plain
  -- member.
  if public.is_assistant_account() then
    raise exception 'accept_invite: not allowed for an assistant account'
      using errcode = '42501';
  end if;

  -- Guard BEFORE consuming: a user who already belongs to a household must not
  -- burn someone else's single-use invite. Fail first, leave the invite valid.
  if exists (select 1 from public.members where user_id = v_uid) then
    raise exception 'accept_invite: user already belongs to a household'
      using errcode = '23505';
  end if;

  -- Guard BEFORE consuming: an assistant invite is not for a human, and must
  -- stay usable by the assistant it was made for. (kind cannot change under us:
  -- clients have no UPDATE on invites.)
  if exists (
    select 1 from public.invites
    where token = p_token and kind = 'assistant'
  ) then
    raise exception 'accept_invite: invalid token'
      using errcode = '22023';
  end if;

  -- Reuse the audited single-use/expiry path from #4. It validates (not
  -- expired, not already consumed, exists), stamps consumed_at/consumed_by, and
  -- returns the household_id -- or raises, which aborts this transaction.
  v_household_id := public.consume_invite(p_token);

  -- Create the joiner's member row (role defaults to 'member').
  insert into public.members (household_id, user_id, display_name, role)
  values (v_household_id, v_uid, p_display_name, 'member');

  return v_household_id;
end;
$$;
