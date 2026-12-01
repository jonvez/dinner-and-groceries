-- Migration: assistant_household_settings_and_self_delete (issue #306)
-- Closes findings L1 and L3 of the non-author security review of PR #305. Must
-- be live before any assistant account exists in prod.
--
-- EXPAND-ONLY (ADR 0015). Both statements narrow access, and none of what they
-- remove is used by the currently deployed app: it never updates households, and
-- removeMember already refuses to delete the caller's own row. Each policy keeps
-- its existing conditions and gains one clause.

-- ===========================================================================
-- 1. households_update: not for assistants (L1). timezone and week_start_day
-- set the family's planning-week boundaries. Owner and plain members keep
-- updating the columns granted in invite_and_household_hardening.
-- ===========================================================================
drop policy households_update on public.households;

create policy households_update on public.households
  for update to authenticated
  using (id = public.current_household_id() and not public.is_household_assistant())
  with check (id = public.current_household_id() and not public.is_household_assistant());

-- ===========================================================================
-- 2. members_delete: never your own row (L3). Only an owner can delete at all,
-- so this stops a direct API call leaving the household without an owner.
-- ===========================================================================
drop policy members_delete on public.members;

create policy members_delete on public.members
  for delete to authenticated
  using (
    household_id = public.current_household_id()
    and public.is_household_owner()
    and user_id <> (select auth.uid())
  );
