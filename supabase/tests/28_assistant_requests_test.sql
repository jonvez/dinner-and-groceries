-- Assistant membership requests and owner approval (issue #289, spec "Identity
-- and approval" + resolutions R2 and R5).
--
-- An assistant account redeems an assistant invite into a PENDING request; only
-- the household owner turns that request into a member row. An approved
-- assistant is a member that cannot read invites.
--
-- The ORDER of each RPC's checks is pinned by error message: throws_ok rolls its
-- statement back, so an unconsumed invite cannot show which check ran first.
-- One rolled-back transaction; fixtures inlined.
begin;
select plan(89);

create schema if not exists tests;

-- Humans: H's owner (11) and plain member (22); G's owner (33).
insert into auth.users (id, instance_id, aud, role, email) values
  ('11111111-1111-1111-1111-111111111111', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-owner@test.local'),
  ('22222222-2222-2222-2222-222222222222', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'h-member@test.local'),
  ('33333333-3333-3333-3333-333333333333', '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', 'g-owner@test.local');

-- Assistant accounts: A1 (approved), A2 (denied), A3 (asks household G), A4
-- (refused attempts only) and A5 (already a member).
insert into auth.users (id, instance_id, aud, role, email, raw_app_meta_data)
select id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated', email,
       '{"provider":"email","kind":"assistant"}'::jsonb
from (values
  ('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'::uuid, 'assistant-1@test.local'),
  ('a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2'::uuid, 'assistant-2@test.local'),
  ('a3a3a3a3-a3a3-a3a3-a3a3-a3a3a3a3a3a3'::uuid, 'assistant-3@test.local'),
  ('a4a4a4a4-a4a4-a4a4-a4a4-a4a4a4a4a4a4'::uuid, 'assistant-4@test.local'),
  ('a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5'::uuid, 'assistant-5@test.local')
) as a(id, email);

insert into public.households (id, name, owner_id) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'Household H', '11111111-1111-1111-1111-111111111111'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'Household G', '33333333-3333-3333-3333-333333333333');

insert into public.members (household_id, user_id, display_name, role) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '11111111-1111-1111-1111-111111111111', 'H Owner', 'owner'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'H Member', 'member'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', '33333333-3333-3333-3333-333333333333', 'G Owner', 'owner');

insert into public.invites (household_id, token, created_by, kind) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1-invite', '11111111-1111-1111-1111-111111111111', 'assistant'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1-invite-2', '11111111-1111-1111-1111-111111111111', 'assistant'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2-invite', '11111111-1111-1111-1111-111111111111', 'assistant'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a2-invite-2', '11111111-1111-1111-1111-111111111111', 'assistant'),
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'a3-invite', '33333333-3333-3333-3333-333333333333', 'assistant'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'spare-invite', '11111111-1111-1111-1111-111111111111', 'assistant'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'member-invite', '11111111-1111-1111-1111-111111111111', 'member');

insert into public.invites (household_id, token, created_by, kind, expires_at) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'expired-invite', '11111111-1111-1111-1111-111111111111', 'assistant', now() - interval '1 day'),
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'member-expired', '11111111-1111-1111-1111-111111111111', 'member', now() - interval '1 day');

insert into public.invites (household_id, token, created_by, kind, consumed_at, consumed_by) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'member-used', '11111111-1111-1111-1111-111111111111', 'member', now(), '22222222-2222-2222-2222-222222222222');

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
-- Schema posture.
-- ===========================================================================
select has_table('public', 'assistant_requests', 'public.assistant_requests exists');
select ok(
  (select relrowsecurity and relforcerowsecurity from pg_class
   where oid = 'public.assistant_requests'::regclass),
  'assistant_requests has RLS enabled and forced');
select table_privs_are('public', 'assistant_requests', 'authenticated', array['SELECT'],
  'authenticated may only SELECT assistant_requests');
select table_privs_are('public', 'assistant_requests', 'anon', array[]::text[],
  'anon has nothing on assistant_requests');

-- All four functions: SECURITY DEFINER with an empty search_path; callable by
-- authenticated, never by anon.
select is(
  (select count(*)::int from pg_proc
   where pronamespace = 'public'::regnamespace
     and proname in ('is_household_assistant', 'request_assistant_membership',
                     'approve_assistant_request', 'deny_assistant_request')
     and prosecdef and proconfig @> array['search_path=""']),
  4, 'the four new functions are SECURITY DEFINER with an empty search_path');
select is(
  (select provolatile::text from pg_proc
   where pronamespace = 'public'::regnamespace and proname = 'is_household_assistant'),
  's', 'is_household_assistant() is stable');

select function_privs_are('public', 'is_household_assistant', array[]::text[], 'authenticated', array['EXECUTE'],
  'authenticated can execute is_household_assistant()');
select function_privs_are('public', 'is_household_assistant', array[]::text[], 'anon', array[]::text[],
  'anon cannot execute is_household_assistant()');
select function_privs_are('public', 'request_assistant_membership', array['text', 'text'], 'authenticated', array['EXECUTE'],
  'authenticated can execute request_assistant_membership');
select function_privs_are('public', 'request_assistant_membership', array['text', 'text'], 'anon', array[]::text[],
  'anon cannot execute request_assistant_membership');
select function_privs_are('public', 'approve_assistant_request', array['uuid'], 'authenticated', array['EXECUTE'],
  'authenticated can execute approve_assistant_request');
select function_privs_are('public', 'approve_assistant_request', array['uuid'], 'anon', array[]::text[],
  'anon cannot execute approve_assistant_request');
select function_privs_are('public', 'deny_assistant_request', array['uuid'], 'authenticated', array['EXECUTE'],
  'authenticated can execute deny_assistant_request');
select function_privs_are('public', 'deny_assistant_request', array['uuid'], 'anon', array[]::text[],
  'anon cannot execute deny_assistant_request');

-- ===========================================================================
-- Authentication comes first in all three RPCs.
-- ===========================================================================
select set_config('role', 'authenticated', true);
select throws_ok(
  $$select public.request_assistant_membership('a1-invite', 'Nobody')$$,
  '28000', 'request_assistant_membership: not authenticated',
  'request: no signed-in user');
select throws_ok(
  $$select public.approve_assistant_request(gen_random_uuid())$$,
  '28000', 'approve_assistant_request: not authenticated',
  'approve: no signed-in user');
select throws_ok(
  $$select public.deny_assistant_request(gen_random_uuid())$$,
  '28000', 'deny_assistant_request: not authenticated',
  'deny: no signed-in user');
select tests.clear_auth();

-- ===========================================================================
-- request_assistant_membership: refusals.
-- ===========================================================================
-- A human is refused even when also a member (assistant check before member
-- check).
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select throws_ok(
  $$select public.request_assistant_membership('a1-invite', 'Human')$$,
  '42501', 'request_assistant_membership: not an assistant account',
  'request: a human caller is refused');
select tests.clear_auth();

-- A4 gets every name and token refusal.
select tests.authenticate_as('a4a4a4a4-a4a4-a4a4-a4a4-a4a4a4a4a4a4');
select throws_ok(
  format($$select public.request_assistant_membership('spare-invite', %L)$$, repeat('x', 61)),
  '22023', 'request_assistant_membership: display name must be 1 to 60 characters',
  'request: a 61-character name is refused');
select throws_ok(
  $$select public.request_assistant_membership('spare-invite', '   ')$$,
  '22023', 'request_assistant_membership: display name must be 1 to 60 characters',
  'request: a blank name is refused');
select throws_ok(
  $$select public.request_assistant_membership('spare-invite', null)$$,
  '22023', 'request_assistant_membership: display name must be 1 to 60 characters',
  'request: a null name is refused');
select throws_ok(
  format($$select public.request_assistant_membership('no-such-token', %L)$$, repeat('x', 61)),
  '22023', 'request_assistant_membership: display name must be 1 to 60 characters',
  'request: the name is checked before the invite');
select throws_ok(
  $$select public.request_assistant_membership('no-such-token', 'Four')$$,
  '22023', 'request_assistant_membership: invalid token',
  'request: a mistyped token is refused');
select throws_ok(
  $$select public.request_assistant_membership(null, 'Four')$$,
  '22023', 'request_assistant_membership: invalid token',
  'request: a null token is refused');
select throws_ok(
  $$select public.request_assistant_membership('member-invite', 'Four')$$,
  '22023', 'request_assistant_membership: invalid token',
  'request: a member invite is refused');
-- Only a kind check that runs BEFORE consume_invite yields this message for an
-- invite consume_invite would also reject.
select throws_ok(
  $$select public.request_assistant_membership('member-expired', 'Four')$$,
  '22023', 'request_assistant_membership: invalid token',
  'request: expired member invite: the kind check runs before consume_invite');
select throws_ok(
  $$select public.request_assistant_membership('member-used', 'Four')$$,
  '22023', 'request_assistant_membership: invalid token',
  'request: consumed member invite: the kind check runs before consume_invite');
select throws_ok(
  $$select public.request_assistant_membership('expired-invite', 'Four')$$,
  '22023', 'consume_invite: token expired',
  'request: an expired assistant invite is refused');
select tests.clear_auth();

select is(
  (select consumed_at from public.invites where token = 'member-invite'),
  null, 'request: the refused member invite is still unconsumed');
select is(
  (select consumed_at from public.invites where token = 'spare-invite'),
  null, 'request: a refused name does not consume the invite');
select is(
  (select count(*)::int from public.assistant_requests),
  0, 'request: no refusal left a request behind');

-- ===========================================================================
-- request_assistant_membership: success.
-- ===========================================================================
select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select lives_ok(
  $$select set_config('tests.a1_request',
      public.request_assistant_membership('a1-invite', '  Claude (laptop)  ')::text, true)$$,
  'request: an assistant with an assistant invite succeeds');
select tests.clear_auth();

select results_eq(
  $$select id, household_id, display_name, requester_email, decision, decided_at, decided_by
    from public.assistant_requests
    where user_id = 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'$$,
  $$values (current_setting('tests.a1_request')::uuid,
            'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
            'Claude (laptop)'::text, 'assistant-1@test.local'::text,
            null::text, null::timestamptz, null::uuid)$$,
  'request: returns the id of a pending row with the trimmed name and the auth email');
select is(
  (select consumed_by from public.invites where token = 'a1-invite'),
  'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'::uuid, 'request: the invite is consumed by the caller');
select is(
  (select count(*)::int from public.members where user_id = 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'),
  0, 'request: no member row is created');

select tests.authenticate_as('a4a4a4a4-a4a4-a4a4-a4a4-a4a4a4a4a4a4');
select throws_ok(
  $$select public.request_assistant_membership('a1-invite', 'Four')$$,
  '22023', 'consume_invite: token already consumed',
  'request: a consumed assistant invite is refused');
select tests.clear_auth();

select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select is(public.current_household_id(), null, 'request: a pending assistant has no household');
select throws_ok(
  $$select public.request_assistant_membership('a1-invite-2', 'Claude again')$$,
  '23505', 'request_assistant_membership: a request is already pending',
  'request: a second request while one is pending is refused');
select throws_ok(
  format($$select public.request_assistant_membership('no-such-token', %L)$$, repeat('x', 61)),
  '23505', 'request_assistant_membership: a request is already pending',
  'request: the pending check runs before the name and invite checks');
select tests.clear_auth();

-- The partial unique index backs the pending check against concurrent calls.
select throws_ok(
  $$insert into public.assistant_requests (household_id, user_id, display_name) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1', 'Twin')$$,
  '23505', null, 'one pending request per user is enforced by the table');

-- A5 is a member AND (seeded) has a pending request: membership is checked
-- first.
insert into public.members (household_id, user_id, display_name, role) values
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5', 'Five', 'assistant');
select tests.authenticate_as('a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5');
select throws_ok(
  $$select public.request_assistant_membership('spare-invite', 'Five')$$,
  '23505', 'request_assistant_membership: user already belongs to a household',
  'request: a caller who is already a member is refused');
select tests.clear_auth();
insert into public.assistant_requests (household_id, user_id, display_name) values
  ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5', 'Five');
select tests.authenticate_as('a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5');
select throws_ok(
  $$select public.request_assistant_membership('spare-invite', 'Five')$$,
  '23505', 'request_assistant_membership: user already belongs to a household',
  'request: the member check runs before the pending check');
select tests.clear_auth();
delete from public.assistant_requests where user_id = 'a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5';
delete from public.members where user_id = 'a5a5a5a5-a5a5-a5a5-a5a5-a5a5a5a5a5a5';

-- A2 asks household H (a 60-character name is allowed); A3 asks household G.
select tests.authenticate_as('a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2');
select lives_ok(
  format($$select set_config('tests.a2_request',
      public.request_assistant_membership('a2-invite', %L)::text, true)$$, repeat('y', 60)),
  'request: a 60-character name is accepted');
select tests.authenticate_as('a3a3a3a3-a3a3-a3a3-a3a3-a3a3a3a3a3a3');
select lives_ok(
  $$select public.request_assistant_membership('a3-invite', 'Three')$$,
  'request: an assistant can ask another household');
select tests.clear_auth();

-- ===========================================================================
-- assistant_requests RLS.
-- ===========================================================================
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select results_eq(
  $$select requester_email from public.assistant_requests order by requester_email$$,
  $$values ('assistant-1@test.local'::text), ('assistant-2@test.local'::text)$$,
  'RLS: the owner sees every request for their household and no other');
select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select results_eq(
  $$select requester_email from public.assistant_requests$$,
  $$values ('assistant-1@test.local'::text)$$,
  'RLS: a requester sees only its own request');
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select is(
  (select count(*)::int from public.assistant_requests),
  0, 'RLS: a plain member sees no requests');
select throws_ok(
  $$insert into public.assistant_requests (household_id, user_id, display_name) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', '22222222-2222-2222-2222-222222222222', 'Forged')$$,
  '42501', null, 'RLS: a client cannot insert a request');
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$update public.assistant_requests set decision = 'approved', decided_at = now()$$,
  '42501', null, 'RLS: even the owner cannot update a request directly');
select throws_ok(
  $$delete from public.assistant_requests$$,
  '42501', null, 'RLS: even the owner cannot delete a request directly');

-- ===========================================================================
-- approve / deny: who may decide.
-- ===========================================================================
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  '42501', 'approve_assistant_request: only the household owner can decide',
  'approve: a plain member is refused');
select throws_ok(
  $$select public.deny_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  '42501', 'deny_assistant_request: only the household owner can decide',
  'deny: a plain member is refused');
select tests.authenticate_as('33333333-3333-3333-3333-333333333333');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  'P0002', 'approve_assistant_request: request not found',
  'approve: another household''s owner cannot see the request');
select throws_ok(
  $$select public.deny_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  'P0002', 'deny_assistant_request: request not found',
  'deny: another household''s owner cannot see the request');
select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  'P0002', 'approve_assistant_request: request not found',
  'approve: a pending assistant cannot approve itself');
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$select public.approve_assistant_request(gen_random_uuid())$$,
  'P0002', 'approve_assistant_request: request not found',
  'approve: an unknown request id is not found');

-- ===========================================================================
-- approve.
-- ===========================================================================
select lives_ok(
  $$select set_config('tests.a1_member',
      public.approve_assistant_request(current_setting('tests.a1_request')::uuid)::text, true)$$,
  'approve: the owner succeeds');
select tests.clear_auth();

select results_eq(
  $$select id, household_id, display_name, role::text from public.members
    where user_id = 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'$$,
  $$values (current_setting('tests.a1_member')::uuid,
            'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
            'Claude (laptop)'::text, 'assistant'::text)$$,
  'approve: returns the id of a new assistant member row');
select results_eq(
  $$select decision, decided_at is not null, decided_by from public.assistant_requests
    where id = current_setting('tests.a1_request')::uuid$$,
  $$values ('approved'::text, true, '11111111-1111-1111-1111-111111111111'::uuid)$$,
  'approve: stamps the decision, time and decider');

select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  '22023', 'approve_assistant_request: already decided',
  'approve: a second approval is refused');
select throws_ok(
  $$select public.deny_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  '22023', 'deny_assistant_request: already decided',
  'deny: denying an approved request is refused');
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  '42501', 'approve_assistant_request: only the household owner can decide',
  'approve: the owner check runs before the decided check');
select throws_ok(
  $$select public.deny_assistant_request(current_setting('tests.a1_request')::uuid)$$,
  '42501', 'deny_assistant_request: only the household owner can decide',
  'deny: the owner check runs before the decided check');
select tests.clear_auth();

-- ===========================================================================
-- deny.
-- ===========================================================================
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select lives_ok(
  $$select public.deny_assistant_request(current_setting('tests.a2_request')::uuid)$$,
  'deny: the owner succeeds');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a2_request')::uuid)$$,
  '22023', 'approve_assistant_request: already decided',
  'approve: approving a denied request is refused');
select throws_ok(
  $$select public.deny_assistant_request(current_setting('tests.a2_request')::uuid)$$,
  '22023', 'deny_assistant_request: already decided',
  'deny: a second denial is refused');
select tests.clear_auth();

select results_eq(
  $$select decision, decided_at is not null, decided_by from public.assistant_requests
    where id = current_setting('tests.a2_request')::uuid$$,
  $$values ('denied'::text, true, '11111111-1111-1111-1111-111111111111'::uuid)$$,
  'deny: stamps the decision, time and decider');
select is(
  (select count(*)::int from public.members where user_id = 'a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2'),
  0, 'deny: no member row is created');

select tests.authenticate_as('a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2');
select lives_ok(
  $$select public.request_assistant_membership('a2-invite-2', 'Two again')$$,
  'deny: the assistant can request again with a fresh invite');
select tests.clear_auth();

-- ===========================================================================
-- The approved assistant: a member, minus owner powers and invite visibility.
-- ===========================================================================
select tests.authenticate_as('a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1');
select is(
  public.current_household_id(), 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'::uuid,
  'assistant: belongs to the approving household');
select ok(public.is_household_assistant(), 'assistant: is_household_assistant() is true');
select ok(not public.is_household_owner(), 'assistant: is not an owner');
select is(
  (select count(*)::int from public.invites),
  0, 'assistant: sees no invite rows');
select results_eq(
  $$select requester_email from public.assistant_requests$$,
  $$values ('assistant-1@test.local'::text)$$,
  'assistant: as a member it still sees only its own request');
select throws_ok(
  $$update public.members set role = 'owner'
    where user_id = 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1'$$,
  '42501', null, 'assistant: cannot promote itself');
select throws_ok(
  $$insert into public.invites (household_id, token, created_by) values
    ('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'bot-minted', 'a1a1a1a1-a1a1-a1a1-a1a1-a1a1a1a1a1a1')$$,
  '42501', null, 'assistant: cannot create an invite');
delete from public.members;
select tests.clear_auth();
select is(
  (select count(*)::int from public.members
   where household_id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'),
  3, 'assistant: cannot delete any member');

-- H has 9 invites. The owner sees all of them; a plain member sees the 3
-- member invites, since assistant invites are owner-only (issue #304).
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select ok(not public.is_household_assistant(), 'owner: is_household_assistant() is false');
select is(
  (select count(*)::int from public.invites),
  9, 'owner: still sees the household''s invites');
select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select ok(not public.is_household_assistant(), 'member: is_household_assistant() is false');
select is(
  (select count(*)::int from public.invites),
  3, 'member: still sees the household''s member invites');
select tests.clear_auth();

-- ===========================================================================
-- A unique violation never surfaces as raw constraint text.
-- ===========================================================================
-- One test session cannot race itself, so a throwaway trigger plays the rival
-- call: its pending row lands while the invite is being consumed, which is after
-- the pending check and before the RPC's own insert.
create function tests.rival_request() returns trigger language plpgsql as $fn$
begin
  insert into public.assistant_requests (household_id, user_id, display_name)
  values (new.household_id, new.consumed_by, 'Rival');
  return new;
end; $fn$;
create trigger rival_request
  after update on public.invites
  for each row when (new.token = 'spare-invite')
  execute function tests.rival_request();

select tests.authenticate_as('a4a4a4a4-a4a4-a4a4-a4a4-a4a4a4a4a4a4');
select throws_ok(
  $$select public.request_assistant_membership('spare-invite', 'Four')$$,
  '23505', 'request_assistant_membership: a request is already pending',
  'request: losing the race for the pending slot reports a pending request');
select tests.clear_auth();
drop trigger rival_request on public.invites;

-- A4 joins household G by another path while its request to H is pending.
insert into public.assistant_requests (id, household_id, user_id, display_name) values
  ('c4c4c4c4-c4c4-c4c4-c4c4-c4c4c4c4c4c4', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'a4a4a4a4-a4a4-a4a4-a4a4-a4a4a4a4a4a4', 'Four');
insert into public.members (household_id, user_id, display_name, role) values
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'a4a4a4a4-a4a4-a4a4-a4a4-a4a4a4a4a4a4', 'Four', 'assistant');
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$select public.approve_assistant_request('c4c4c4c4-c4c4-c4c4-c4c4-c4c4c4c4c4c4')$$,
  '23505', 'approve_assistant_request: user already belongs to a household',
  'approve: a requester who has since joined a household is refused');
select tests.clear_auth();

-- ===========================================================================
-- approve re-checks the assistant marker. A2 has one denied and one pending
-- request in H; its marker is removed.
-- ===========================================================================
select set_config('tests.a2_pending',
  (select id::text from public.assistant_requests
   where user_id = 'a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2' and decision is null), true);
update auth.users set raw_app_meta_data = raw_app_meta_data - 'kind'
where id = 'a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2';

select tests.authenticate_as('22222222-2222-2222-2222-222222222222');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a2_pending')::uuid)$$,
  '42501', 'approve_assistant_request: only the household owner can decide',
  'approve: the owner check runs before the marker check');
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a2_request')::uuid)$$,
  '22023', 'approve_assistant_request: already decided',
  'approve: the decided check runs before the marker check');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a2_pending')::uuid)$$,
  '22023', 'approve_assistant_request: requester is not an assistant account',
  'approve: a requester who lost the assistant marker is refused');
select tests.clear_auth();

select is(
  (select count(*)::int from public.members where user_id = 'a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2'),
  0, 'approve: no member row for an unmarked requester');
select is(
  (select decision from public.assistant_requests
   where id = current_setting('tests.a2_pending')::uuid),
  null, 'approve: the unmarked requester''s request stays undecided');

-- An unmarked requester who is also a member: only a marker check that runs
-- before the member insert yields this message.
insert into public.members (household_id, user_id, display_name, role) values
  ('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', 'a2a2a2a2-a2a2-a2a2-a2a2-a2a2a2a2a2a2', 'Two', 'member')
on conflict (user_id) do nothing;
select tests.authenticate_as('11111111-1111-1111-1111-111111111111');
select throws_ok(
  $$select public.approve_assistant_request(current_setting('tests.a2_pending')::uuid)$$,
  '22023', 'approve_assistant_request: requester is not an assistant account',
  'approve: the marker check runs before the member insert');
select tests.clear_auth();

select * from finish();
rollback;
