-- Migration: assistant_requests (issue #289)
-- Design of record: docs/superpowers/specs/2026-11-11-mcp-companion-design.md,
-- "Identity and approval" and "Builder-check resolutions" R2 and R5.
--
-- An assistant joins a household in two steps: the assistant account redeems an
-- assistant invite into a PENDING request, and the owner approves the identity
-- that actually showed up. Only approval creates a member row, so until then
-- current_household_id() is null for the assistant and RLS shows it nothing.
--
-- EXPAND-ONLY (ADR 0015). A new table and new functions the currently deployed
-- app never calls. The one change to existing behaviour narrows invites_select
-- for assistant members, and no such member can exist before this ships.

-- ===========================================================================
-- 1. assistant_requests
-- ===========================================================================
create table public.assistant_requests (
  id              uuid primary key default gen_random_uuid(),
  household_id    uuid not null references public.households (id) on delete cascade,
  user_id         uuid not null references auth.users (id) on delete cascade,
  display_name    text not null check (length(trim(display_name)) between 1 and 60),
  -- Captured from auth.users by the request RPC (R5): the one fact on the
  -- approval card the requester cannot choose.
  requester_email text,
  requested_at    timestamptz not null default now(),
  decision        text check (decision in ('approved', 'denied')),
  decided_at      timestamptz,
  decided_by      uuid references auth.users (id) on delete set null,
  -- decision and decided_at are set together or not at all.
  check ((decision is null) = (decided_at is null))
);

create index assistant_requests_household_id_idx
  on public.assistant_requests (household_id);

-- At most one PENDING request per account; decided rows remain as history. This
-- also settles two concurrent requests: the second fails with 23505, which rolls
-- back its invite consumption. The request RPC re-raises it with its own message.
create unique index assistant_requests_pending_user_key
  on public.assistant_requests (user_id)
  where decision is null;

-- ===========================================================================
-- 2. RLS + grants. Clients only read; every write goes through the RPCs below.
-- ===========================================================================
revoke all on public.assistant_requests from anon, authenticated;
grant select on public.assistant_requests to authenticated;

alter table public.assistant_requests enable row level security;
alter table public.assistant_requests force row level security;

-- The household's owner sees its requests; a requester sees its own.
create policy assistant_requests_select on public.assistant_requests
  for select to authenticated
  using (
    (household_id = public.current_household_id() and public.is_household_owner())
    or user_id = (select auth.uid())
  );

-- ===========================================================================
-- 3. is_household_assistant() — mirrors is_household_owner().
-- ===========================================================================
create function public.is_household_assistant()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.members
    where user_id = (select auth.uid())
      and role = 'assistant'
  );
$$;

revoke all on function public.is_household_assistant() from public, anon;
grant execute on function public.is_household_assistant() to authenticated;

-- ===========================================================================
-- 4. invites_select: an assistant member reads no invite row, so it never sees a
-- token (R2). Owners and plain members are unaffected.
-- ===========================================================================
drop policy invites_select on public.invites;

create policy invites_select on public.invites
  for select to authenticated
  using (
    household_id = public.current_household_id()
    and not public.is_household_assistant()
  );

-- ===========================================================================
-- 5. request_assistant_membership(token, display_name) -> request_id
-- Redeems an assistant invite into a pending request. Creates no member row.
-- Every check runs BEFORE the invite is consumed, so a refused call leaves the
-- invite usable.
-- ===========================================================================
create function public.request_assistant_membership(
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
  v_display_name text := trim(p_display_name);
  v_household_id uuid;
  v_request_id uuid;
begin
  if v_uid is null then
    raise exception 'request_assistant_membership: not authenticated'
      using errcode = '28000';
  end if;

  -- A human never takes the assistant path.
  if not public.is_assistant_account() then
    raise exception 'request_assistant_membership: not an assistant account'
      using errcode = '42501';
  end if;

  if exists (select 1 from public.members where user_id = v_uid) then
    raise exception 'request_assistant_membership: user already belongs to a household'
      using errcode = '23505';
  end if;

  if exists (
    select 1 from public.assistant_requests
    where user_id = v_uid and decision is null
  ) then
    raise exception 'request_assistant_membership: a request is already pending'
      using errcode = '23505';
  end if;

  if v_display_name is null or length(v_display_name) not between 1 and 60 then
    raise exception 'request_assistant_membership: display name must be 1 to 60 characters'
      using errcode = '22023';
  end if;

  -- Only an assistant invite counts, checked BEFORE consuming: a member invite
  -- pasted into setup by mistake must stay usable. (kind cannot change under us:
  -- clients have no UPDATE on invites.)
  if not exists (
    select 1 from public.invites
    where token = p_token and kind = 'assistant'
  ) then
    raise exception 'request_assistant_membership: invalid token'
      using errcode = '22023';
  end if;

  -- The audited single-use + expiry path; raises if the invite is spent.
  v_household_id := public.consume_invite(p_token);

  -- A concurrent call can pass the pending check above too; the unique index
  -- stops it here. Re-raise so no constraint text reaches the client.
  begin
    insert into public.assistant_requests (
      household_id, user_id, display_name, requester_email
    )
    values (
      v_household_id,
      v_uid,
      v_display_name,
      (select email from auth.users where id = v_uid)
    )
    returning id into v_request_id;
  exception
    when unique_violation then
      raise exception 'request_assistant_membership: a request is already pending'
        using errcode = '23505';
  end;

  return v_request_id;
end;
$$;

-- ===========================================================================
-- 6. approve_assistant_request(request_id) -> member_id
-- Owner-only. The request row is locked, so a double-clicked Approve (or a
-- racing Deny) waits and then finds it decided.
-- ===========================================================================
create function public.approve_assistant_request(p_request_id uuid)
returns uuid
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_request public.assistant_requests%rowtype;
  v_member_id uuid;
begin
  if v_uid is null then
    raise exception 'approve_assistant_request: not authenticated'
      using errcode = '28000';
  end if;

  -- Scoped to the caller's household, so another household's request is
  -- indistinguishable from a missing one.
  select * into v_request
  from public.assistant_requests
  where id = p_request_id
    and household_id = public.current_household_id()
  for update;

  if not found then
    raise exception 'approve_assistant_request: request not found'
      using errcode = 'P0002';
  end if;

  if not public.is_household_owner() then
    raise exception 'approve_assistant_request: only the household owner can decide'
      using errcode = '42501';
  end if;

  if v_request.decision is not null then
    raise exception 'approve_assistant_request: already decided'
      using errcode = '22023';
  end if;

  -- The marker may have been removed since the request was made; only a marked
  -- account becomes an assistant member. The request stays undecided.
  if not exists (
    select 1 from auth.users
    where id = v_request.user_id
      and raw_app_meta_data ->> 'kind' = 'assistant'
  ) then
    raise exception 'approve_assistant_request: requester is not an assistant account'
      using errcode = '22023';
  end if;

  -- The requester may have joined a household while the request was pending.
  begin
    insert into public.members (household_id, user_id, display_name, role)
    values (v_request.household_id, v_request.user_id, v_request.display_name, 'assistant')
    returning id into v_member_id;
  exception
    when unique_violation then
      raise exception 'approve_assistant_request: user already belongs to a household'
        using errcode = '23505';
  end;

  update public.assistant_requests
  set decision = 'approved',
      decided_at = now(),
      decided_by = v_uid
  where id = v_request.id;

  return v_member_id;
end;
$$;

-- ===========================================================================
-- 7. deny_assistant_request(request_id)
-- Same guards as approve; only stamps the decision.
-- ===========================================================================
create function public.deny_assistant_request(p_request_id uuid)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_request public.assistant_requests%rowtype;
begin
  if v_uid is null then
    raise exception 'deny_assistant_request: not authenticated'
      using errcode = '28000';
  end if;

  select * into v_request
  from public.assistant_requests
  where id = p_request_id
    and household_id = public.current_household_id()
  for update;

  if not found then
    raise exception 'deny_assistant_request: request not found'
      using errcode = 'P0002';
  end if;

  if not public.is_household_owner() then
    raise exception 'deny_assistant_request: only the household owner can decide'
      using errcode = '42501';
  end if;

  if v_request.decision is not null then
    raise exception 'deny_assistant_request: already decided'
      using errcode = '22023';
  end if;

  update public.assistant_requests
  set decision = 'denied',
      decided_at = now(),
      decided_by = v_uid
  where id = v_request.id;
end;
$$;

-- Authenticated-only. anon is named because a project's default privileges can
-- grant it directly, which revoking PUBLIC alone does not undo.
revoke all on function public.request_assistant_membership(text, text) from public, anon;
revoke all on function public.approve_assistant_request(uuid) from public, anon;
revoke all on function public.deny_assistant_request(uuid) from public, anon;
grant execute on function public.request_assistant_membership(text, text) to authenticated;
grant execute on function public.approve_assistant_request(uuid) to authenticated;
grant execute on function public.deny_assistant_request(uuid) to authenticated;
