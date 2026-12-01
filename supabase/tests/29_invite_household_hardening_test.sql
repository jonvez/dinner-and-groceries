-- Invite + household hardening (issue #304; findings F1 and F2 of the PR #303
-- security review).
--
--   * F1: consume_invite() is internal. Only the SECURITY DEFINER RPCs that call
--     it may burn an invite, and assistant invites are visible to the owner only.
--   * F2: a client may UPDATE only households.name, timezone and
--     week_start_day, so owner_id (and identity columns) cannot be rewritten.
--
-- That the definer RPCs still consume invites is proven by 04_invites_integrity
-- (accept_invite) and 28_assistant_requests (request_assistant_membership).
-- One rolled-back transaction; fixtures inlined.
begin;
select plan(23);

create schema if not exists tests;

-- H: owner (11), plain member (22), assistant member (a1). K: owner (33).
insert into auth.users (id, instance_id, aud, role, email) values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-owner@test.local'),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-member@test.local'),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'k-owner@test.local');

insert into auth.users (id, instance_id, aud, role, email, raw_app_meta_data) values
  ('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'assistant-1@test.local',
   '{"provider":"email","kind":"assistant"}'::jsonb);

insert into public.households (id, name, owner_id) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Household H', '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Household K', '33333333-3333-3333-3333-333333333333');

insert into public.members (household_id, user_id, display_name, role) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'H Owner', 'owner'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'H Member', 'member'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'H Assistant', 'assistant'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '33333333-3333-3333-3333-333333333333', 'K Owner', 'owner');

insert into public.invites (household_id, token, created_by, kind) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'h-member-invite', '11111111-1111-1111-1111-111111111111', 'member'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'h-assistant-invite', '11111111-1111-1111-1111-111111111111', 'assistant'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'k-assistant-invite', '33333333-3333-3333-3333-333333333333', 'assistant');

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

-- ===========================================================================
-- F1: consume_invite() is not callable by any API client.
-- ===========================================================================
select ok(
  not has_function_privilege('authenticated', 'public.consume_invite(text)', 'execute'),
  'authenticated cannot execute consume_invite()');
select ok(
  not has_function_privilege('anon', 'public.consume_invite(text)', 'execute'),
  'anon cannot execute consume_invite()');

-- A household member who holds a token still cannot burn it.
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select throws_ok(
  $$select public.consume_invite('h-assistant-invite')$$,
  '42501', 'permission denied for function consume_invite',
  'a member cannot burn an assistant invite directly');
select throws_ok(
  $$select public.consume_invite('h-member-invite')$$,
  '42501', 'permission denied for function consume_invite',
  'a member cannot burn a member invite directly');
select tests.clear_auth();
select is(
  (select count(*)::int from public.invites
   where token in ('h-member-invite', 'h-assistant-invite') and consumed_at is null),
  2, 'both invites are still unconsumed');

-- ===========================================================================
-- F1: assistant invites are visible to the owner only.
-- ===========================================================================
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select is(
  (select count(*)::int from public.invites where kind = 'assistant'),
  0, 'a plain member selects zero assistant invites');
select results_eq(
  $$select token from public.invites order by token$$,
  $$values ('h-member-invite'::text)$$,
  'a plain member still sees their household''s member invites, and no others');

select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select results_eq(
  $$select token from public.invites order by token$$,
  $$values ('h-assistant-invite'::text), ('h-member-invite'::text)$$,
  'the owner sees both kinds for their household, and no other household''s');
-- The app creates invites with insert ... returning, which needs SELECT on the
-- new row.
select lives_ok(
  $$insert into public.invites (household_id, token, created_by, kind) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'h-assistant-new', '11111111-1111-1111-1111-111111111111', 'assistant')
    returning token, expires_at$$,
  'the owner can create an assistant invite and read it back');

select tests.authenticate_as('33333333-3333-3333-3333-333333333333');
select results_eq(
  $$select token from public.invites order by token$$,
  $$values ('k-assistant-invite'::text)$$,
  'another household''s owner sees only their own assistant invite');

select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select is(
  (select count(*)::int from public.invites),
  0, 'an assistant member still sees no invites of either kind');
select tests.clear_auth();

-- ===========================================================================
-- F2: households UPDATE is column-scoped.
-- ===========================================================================
-- Exhaustive, so a column added later is not silently client-writable.
select is(
  (select string_agg(attname, ',' order by attname)
   from pg_attribute
   where attrelid = 'public.households'::regclass
     and attnum > 0 and not attisdropped
     and has_column_privilege('authenticated', attrelid, attnum, 'UPDATE')),
  'name,timezone,week_start_day',
  'authenticated may UPDATE only name, timezone and week_start_day');
select ok(
  not has_table_privilege('authenticated', 'public.households', 'UPDATE'),
  'authenticated holds no table-level UPDATE on households');
select ok(
  not has_any_column_privilege('anon', 'public.households', 'UPDATE'),
  'anon cannot UPDATE any households column');

select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select throws_ok(
  $$update public.households set owner_id = '22222222-2222-2222-2222-222222222222'$$,
  '42501', 'permission denied for table households',
  'a plain member cannot rewrite owner_id');
select throws_ok(
  $$update public.households
    set name = 'Smuggled', owner_id = '22222222-2222-2222-2222-222222222222'$$,
  '42501', 'permission denied for table households',
  'an allowed column does not smuggle owner_id through');
select throws_ok(
  $$update public.households set id = gen_random_uuid()$$,
  '42501', 'permission denied for table households',
  'a plain member cannot rewrite the household id');

select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select throws_ok(
  $$update public.households set owner_id = 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'$$,
  '42501', 'permission denied for table households',
  'an assistant member cannot rewrite owner_id');

select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$update public.households set owner_id = '22222222-2222-2222-2222-222222222222'$$,
  '42501', 'permission denied for table households',
  'not even the owner can rewrite owner_id from a client');
select tests.clear_auth();

select results_eq(
  $$select name, owner_id from public.households
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'$$,
  $$values ('Household H'::text, '11111111-1111-1111-1111-111111111111'::uuid)$$,
  'the refused updates changed nothing');

-- The columns a member legitimately edits stay writable.
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select lives_ok(
  $$update public.households
    set name = 'H renamed', timezone = 'Europe/London', week_start_day = 0$$,
  'a plain member can still update name, timezone and week_start_day');
select tests.clear_auth();

select results_eq(
  $$select name, timezone, week_start_day::int from public.households
    where id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'$$,
  $$values ('H renamed'::text, 'Europe/London'::text, 0)$$,
  'the member''s update was applied');
select is(
  (select name from public.households where id = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'),
  'Household K', 'the unfiltered update stayed inside the member''s household');

select * from finish();
rollback;
