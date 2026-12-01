-- Assistant markers on invites and accounts (issue #288, spec resolution R1).
--
-- Two markers, both enforced in the database so the owner's approval step cannot
-- be skipped:
--   * invites.kind ('member' | 'assistant'): accept_invite refuses an assistant
--     invite WITHOUT burning it.
--   * auth.users.raw_app_meta_data ->> 'kind' = 'assistant' (set by the owner in
--     the dashboard, not user-editable): accept_invite and create_household
--     refuse such a caller, so an assistant can never become an owner or a plain
--     member.
--
-- These are the six R1 combinations on the existing join paths; the assistant
-- request path's own checks are tested with its RPC. A final section pins the
-- ORDER of the guards by error code and message: throws_ok rolls its statement
-- back, so an unconsumed invite cannot show which check ran first. One
-- rolled-back transaction; fixtures inlined.
begin;
select plan(23);

create schema if not exists tests;

insert into auth.users (id, instance_id, aud, role, email) values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-owner@test.local'),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'joiner@test.local'),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'refused-human@test.local'),
  ('44444444-4444-4444-4444-444444444444', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'founder@test.local');

-- The assistant account: the marker lives in app metadata.
insert into auth.users (id, instance_id, aud, role, email, raw_app_meta_data) values
  ('55555555-5555-5555-5555-555555555555', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'assistant@test.local',
   '{"provider":"email","kind":"assistant"}');

insert into public.households (id, name, owner_id) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Household H', '11111111-1111-1111-1111-111111111111');

insert into public.members (id, household_id, user_id, display_name, role) values
  ('a0000001-0000-0000-0000-000000000001', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'H Owner', 'owner');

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
-- invites.kind
-- ===========================================================================
-- 1
select has_column('public', 'invites', 'kind', 'invites.kind exists');

-- The owner mints invites through RLS, as the app does. Two omit `kind` (the
-- currently deployed app's insert shape); two are assistant invites.
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
insert into public.invites (household_id, token, created_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'member-token', '11111111-1111-1111-1111-111111111111'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'member-token-2', '11111111-1111-1111-1111-111111111111');
select tests.clear_auth();

-- 2
select is(
  (select kind from public.invites where token = 'member-token'),
  'member', 'invites.kind defaults to member');

select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
-- 3
select lives_ok(
  $$insert into public.invites (household_id, token, created_by, kind) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'assistant-token', '11111111-1111-1111-1111-111111111111', 'assistant'),
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'assistant-token-2', '11111111-1111-1111-1111-111111111111', 'assistant')$$,
  'an owner can create an assistant invite');
-- 4
select throws_ok(
  $$insert into public.invites (household_id, token, created_by, kind) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'robot-token', '11111111-1111-1111-1111-111111111111', 'robot')$$,
  '23514', null, 'invites.kind rejects any other value');
select tests.clear_auth();

-- ===========================================================================
-- is_assistant_account(): internal to the definer RPCs, granted to nobody.
-- ===========================================================================
-- 5
select has_function('public', 'is_assistant_account', array[]::text[],
  'public.is_assistant_account() exists');
-- 6
select ok(
  (select prosecdef and provolatile = 's' and proconfig @> array['search_path=""']
   from pg_proc where proname = 'is_assistant_account' and pronamespace = 'public'::regnamespace),
  'is_assistant_account() is stable, SECURITY DEFINER, with an empty search_path');
-- 7-8
select function_privs_are('public', 'is_assistant_account', array[]::text[], 'authenticated', array[]::text[],
  'authenticated cannot execute is_assistant_account()');
select function_privs_are('public', 'is_assistant_account', array[]::text[], 'anon', array[]::text[],
  'anon cannot execute is_assistant_account()');

-- ===========================================================================
-- R1 combination 1: human + member invite -> joins.
-- ===========================================================================
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
-- 9
select lives_ok(
  $$select public.accept_invite('member-token', 'Joiner')$$,
  'human + member invite: accept_invite succeeds');
select tests.clear_auth();

-- ===========================================================================
-- R1 combination 2: human + assistant invite -> refused, invite not burned.
-- ===========================================================================
select tests.authenticate_as('33333333-3333-3333-3333-333333333333');
-- 10
select throws_ok(
  $$select public.accept_invite('assistant-token', 'Sneaky Human')$$,
  '22023', 'accept_invite: invalid token',
  'human + assistant invite: accept_invite refuses');
select tests.clear_auth();
-- 11
select is(
  (select consumed_at from public.invites where token = 'assistant-token'),
  null, 'human + assistant invite: the invite is not consumed');

-- ===========================================================================
-- R1 combinations 3 and 4: an assistant account can never use accept_invite.
-- ===========================================================================
select tests.authenticate_as('55555555-5555-5555-5555-555555555555');
-- 12
select throws_ok(
  $$select public.accept_invite('member-token-2', 'Bot')$$,
  '42501', null, 'assistant account + member invite: accept_invite refuses');
-- 13
select throws_ok(
  $$select public.accept_invite('assistant-token-2', 'Bot')$$,
  '42501', null, 'assistant account + assistant invite: accept_invite refuses');

-- ===========================================================================
-- R1 combination 5: an assistant account can never own a household.
-- ===========================================================================
-- 14
select throws_ok(
  $$select public.create_household('Bot House', 'Bot')$$,
  '42501', null, 'assistant account: create_household refuses');
select tests.clear_auth();

-- 15-17: none of the refusals left a trace.
select is(
  (select count(*)::int from public.invites
   where token in ('member-token-2', 'assistant-token-2') and consumed_at is not null),
  0, 'assistant account: neither invite is consumed');
select is(
  (select count(*)::int from public.members where user_id = '55555555-5555-5555-5555-555555555555'),
  0, 'assistant account: no member row exists');
select is(
  (select count(*)::int from public.households where owner_id = '55555555-5555-5555-5555-555555555555'),
  0, 'assistant account: no household exists');

-- ===========================================================================
-- R1 combination 6: a human can still create a household.
-- ===========================================================================
select tests.authenticate_as('44444444-4444-4444-4444-444444444444');
-- 18
select lives_ok(
  $$select public.create_household('Founders', 'Founder')$$,
  'human: create_household succeeds');
select tests.clear_auth();

-- 19: a user who merely SELF-declares the marker in user metadata (which users
-- can edit) is still a human: only app metadata counts.
insert into auth.users (id, instance_id, aud, role, email, raw_user_meta_data) values
  ('66666666-6666-6666-6666-666666666666', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'claimant@test.local',
   '{"kind":"assistant"}');
select tests.authenticate_as('66666666-6666-6666-6666-666666666666');
select lives_ok(
  $$select public.create_household('Claimants', 'Claimant')$$,
  'user metadata does not mark an assistant account');
select tests.clear_auth();

-- ===========================================================================
-- Guard order, pinned by error code and message.
-- ===========================================================================
-- Two assistant invites that consume_invite would also reject: one expired, one
-- already consumed.
insert into public.invites (household_id, token, created_by, kind, expires_at) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'assistant-expired', '11111111-1111-1111-1111-111111111111', 'assistant', now() - interval '1 day');
insert into public.invites (household_id, token, created_by, kind, consumed_at, consumed_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'assistant-used', '11111111-1111-1111-1111-111111111111', 'assistant', now(), '22222222-2222-2222-2222-222222222222');

-- 20-21: accept_invite checks the kind BEFORE it calls consume_invite.
select tests.authenticate_as('33333333-3333-3333-3333-333333333333');
select throws_ok(
  $$select public.accept_invite('assistant-expired', 'Sneaky Human')$$,
  '22023', 'accept_invite: invalid token',
  'expired assistant invite: the kind check runs before consume_invite');
select throws_ok(
  $$select public.accept_invite('assistant-used', 'Sneaky Human')$$,
  '22023', 'accept_invite: invalid token',
  'consumed assistant invite: the kind check runs before consume_invite');
select tests.clear_auth();

-- An account that is marked as an assistant AND is already a member.
insert into public.members (household_id, user_id, display_name, role) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '55555555-5555-5555-5555-555555555555', 'Bot', 'assistant');

-- 22-23: the assistant-account guard comes before the already-member guard.
select tests.authenticate_as('55555555-5555-5555-5555-555555555555');
select throws_ok(
  $$select public.accept_invite('member-token-2', 'Bot')$$,
  '42501', 'accept_invite: not allowed for an assistant account',
  'assistant member: accept_invite refuses the account before checking membership');
select throws_ok(
  $$select public.create_household('Bot House', 'Bot')$$,
  '42501', 'create_household: not allowed for an assistant account',
  'assistant member: create_household refuses the account before checking membership');
select tests.clear_auth();

select * from finish();
rollback;
