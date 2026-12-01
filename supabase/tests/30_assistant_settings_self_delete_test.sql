-- Assistants can't change household settings; an owner can't delete their own
-- member row (issue #306, findings L1 and L3 of the security review of PR #305).
--
-- An RLS-refused UPDATE or DELETE is not an error, it matches nothing. So each
-- refusal is pinned twice: by the affected-row count, and by the data that
-- survived. One rolled-back transaction; fixtures inlined.
begin;
select plan(16);

create schema if not exists tests;

-- Household H: owner (11), two plain members (22, 44) and an assistant (a1).
-- Household G: owner (33).
insert into auth.users (id, instance_id, aud, role, email) values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-owner@test.local'),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-member@test.local'),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-member-2@test.local'),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'g-owner@test.local');

insert into auth.users (id, instance_id, aud, role, email, raw_app_meta_data) values
  ('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'assistant-1@test.local',
   '{"provider":"email","kind":"assistant"}'::jsonb);

insert into public.households (id, name, owner_id) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Household H', '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Household G', '33333333-3333-3333-3333-333333333333');

insert into public.members (id, household_id, user_id, display_name, role) values
  ('a0000001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'H Owner', 'owner'),
  ('a0000002-0000-0000-0000-000000000002', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'H Member', 'member'),
  ('a0000004-0000-0000-0000-000000000004', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '44444444-4444-4444-4444-444444444444', 'H Member Two', 'member'),
  ('b0000001-0000-0000-0000-000000000001', 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '33333333-3333-3333-3333-333333333333', 'G Owner', 'owner');

insert into public.invites (household_id, token, created_by, kind) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1-invite', '11111111-1111-1111-1111-111111111111', 'assistant');

create or replace function tests.authenticate_as(p_user_id uuid) returns void language plpgsql as $fn$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claims', json_build_object('sub', p_user_id::text, 'role', 'authenticated')::text, true);
end; $fn$;

create or replace function tests.clear_auth() returns void language plpgsql as $fn$
begin
  perform set_config('role', 'postgres', true);
  perform set_config('request.jwt.claims', null, true);
end; $fn$;

grant usage on schema tests to authenticated;
grant execute on all functions in schema tests to authenticated;

-- Approve the assistant the way prod does: it requests, the owner approves.
do $setup$
declare
  v_request uuid;
begin
  perform tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
  v_request := public.request_assistant_membership('a1-invite', 'Claude');
  perform tests.authenticate_as('11111111-1111-1111-1111-111111111111');
  perform public.approve_assistant_request(v_request);
  perform tests.clear_auth();
end; $setup$;

-- ===========================================================================
-- households_update: an approved assistant cannot change household settings.
-- ===========================================================================
select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
-- Preconditions, so "0 rows" below cannot pass for want of membership.
select ok(
  public.current_household_id() = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
    and public.is_household_assistant(),
  'precondition: an approved assistant of household H');
select results_eq(
  $$select name, timezone, week_start_day::int from public.households$$,
  $$values ('Household H'::text, 'America/Los_Angeles'::text, 1)$$,
  'assistant: can still read its household');

with u as (update public.households set week_start_day = 3 returning 1)
select is((select count(*)::int from u), 0,
  'assistant: updating week_start_day affects 0 rows');
with u as (update public.households set timezone = 'Europe/London' returning 1)
select is((select count(*)::int from u), 0,
  'assistant: updating timezone affects 0 rows');
with u as (update public.households set name = 'Bot renamed' returning 1)
select is((select count(*)::int from u), 0,
  'assistant: updating name affects 0 rows');
select tests.clear_auth();

select results_eq(
  $$select name, timezone, week_start_day::int from public.households
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'$$,
  $$values ('Household H'::text, 'America/Los_Angeles'::text, 1)$$,
  'assistant: the household settings are unchanged');

-- ===========================================================================
-- households_update: humans keep what they had. The updates are unfiltered, so a
-- count of 1 also pins the household scope.
-- ===========================================================================
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
with u as (
  update public.households
  set name = 'Member renamed', timezone = 'Europe/London', week_start_day = 0
  returning 1)
select is((select count(*)::int from u), 1,
  'member: can update name, timezone and week_start_day');
select results_eq(
  $$select name, timezone, week_start_day::int from public.households$$,
  $$values ('Member renamed'::text, 'Europe/London'::text, 0)$$,
  'member: the update was applied');

select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
with u as (
  update public.households
  set name = 'Owner renamed', timezone = 'Asia/Tokyo', week_start_day = 6
  returning 1)
select is((select count(*)::int from u), 1,
  'owner: can update name, timezone and week_start_day');
select results_eq(
  $$select name, timezone, week_start_day::int from public.households$$,
  $$values ('Owner renamed'::text, 'Asia/Tokyo'::text, 6)$$,
  'owner: the update was applied');
select tests.clear_auth();

select results_eq(
  $$select name, timezone, week_start_day::int from public.households
    where id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'$$,
  $$values ('Household G'::text, 'America/Los_Angeles'::text, 1)$$,
  'another household is untouched');

-- ===========================================================================
-- members_delete: the owner cannot delete their own row; removing others works.
-- ===========================================================================
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
with d as (
  delete from public.members
  where id = 'a0000001-0000-0000-0000-000000000001' returning 1)
select is((select count(*)::int from d), 0,
  'owner: deleting their own member row affects 0 rows');
select ok(
  public.is_household_owner(),
  'owner: is still the household owner');

with d as (
  delete from public.members
  where id = 'a0000002-0000-0000-0000-000000000002' returning 1)
select is((select count(*)::int from d), 1,
  'owner: can still delete another member');

-- No WHERE and no RETURNING: members_select stays out of it, so members_delete
-- alone decides which of all the rows go.
delete from public.members;
select tests.clear_auth();

select results_eq(
  $$select id from public.members
    where household_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'$$,
  $$values ('a0000001-0000-0000-0000-000000000001'::uuid)$$,
  'owner: an unfiltered delete removes the others, assistant included, and skips their own row');
select is(
  (select count(*)::int from public.members
   where household_id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
  1, 'another household''s members are untouched');

select * from finish();
rollback;
