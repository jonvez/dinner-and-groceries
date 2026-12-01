-- Migration: invite_and_household_hardening (issue #304)
-- Closes findings F1 and F2 of the non-author security review of PR #303. Both
-- must be live before owners can mint assistant invites in the app.
--
-- EXPAND-ONLY (ADR 0015). Every statement narrows access, and none of what it
-- removes is used by the currently deployed app: it never calls consume_invite,
-- never reads an assistant invite as a non-owner, and never updates households.

-- ===========================================================================
-- 1. consume_invite is internal (F1). Only accept_invite and
-- request_assistant_membership call it; both are SECURITY DEFINER and owned by
-- the same role, so they keep working. A client calling it directly could only
-- burn an invite without joining anything.
-- ===========================================================================
revoke execute on function public.consume_invite(text) from authenticated, anon;

-- ===========================================================================
-- 2. invites_select: assistant invites are visible to the owner only (F1).
-- Plain members still see member invites; assistant members still see none.
-- ===========================================================================
drop policy invites_select on public.invites;

create policy invites_select on public.invites
  for select to authenticated
  using (
    household_id = public.current_household_id()
    and not public.is_household_assistant()
    and (kind = 'member' or public.is_household_owner())
  );

-- ===========================================================================
-- 3. households: column-scoped UPDATE (F2). owner_id, id and created_at are no
-- longer client-writable; households_update still decides which row. A column
-- added later is not client-writable until it is granted here by a new
-- migration.
-- ===========================================================================
revoke update on public.households from authenticated;
grant update (name, timezone, week_start_day) on public.households to authenticated;
