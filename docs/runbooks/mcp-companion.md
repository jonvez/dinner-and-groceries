# Runbook: the MCP companion (Claude as a household assistant)

For the household owner. It covers creating the assistant account, installing and setting up the
local stdio MCP server, registering it with Claude Code and Claude desktop, revoking it, and the
prod auth decision.

Design: `docs/superpowers/specs/2026-11-11-mcp-companion-design.md`.

Do the steps in order. §7 has read-only checks to run **before** §2, and an owner decision about
email sign-up on prod (the recommendation is to change nothing).

## 1. What it is, and the trust model

A small server (`mcp/server.ts`) that runs on the owner's Mac over stdio. A Claude client launches
it and uses its seven tools to read and write recipes, the week and the grocery list. It signs in
to the app as its own account, the **assistant**, which joins the household as a member with
`role = 'assistant'` and shows an `Assistant` badge.

The assistant's sign-in (email, password and session) lives only in the macOS Keychain, written by
the setup command. Nothing is written to disk and nothing is logged.

**The trust model is member-level data access, minus invites (R2).** From the spec, resolution R2,
the accepted residual risk:

> Accepted residual risk (for the security review): otherwise an approved assistant has exactly a
> member's data access. It can update or delete any dish, proposal, slot, grocery item, section or
> comment, ~~and update `households`~~ (closed by migration 20261201130000). On the laptop, Claude
> Code can read the Keychain item and call PostgREST directly, so "no delete tools" limits a
> well-behaved client but is **not** a boundary. Mitigations: attribution (`created_by`, events),
> the owner's Remove control (R3), and dashboard ban.

Two updates since the spec was written:

- Invites are hidden from assistants (`invites_select`), as R2 decided.
- Writes to `households` (name, timezone, week start day) are **now closed** to assistants too
  (migration `20261201130000`). The spec's "and update `households`" no longer applies. Everything
  else in the quote still does.

So treat the laptop as the boundary. Anyone or anything that can run as you on that Mac can act as
the assistant. Revoke (§6) if you doubt the laptop.

## 2. Create the assistant user (the owner, in the Supabase dashboard)

Do §7's pre-checks first.

1. Dashboard → Authentication → Users → **Add user** → *Create new user*:
   - **Email:** an address on a domain you control (for example `claude-laptop@<your domain>`), so
     password-reset mail can't be intercepted;
   - **Password:** long and random (a password manager's generator, 32+ characters). Keep it until
     setup in §4, then it lives in the Keychain. **Don't leave this field empty.** Supabase then
     creates a user with *no* password, and setup can only say "The app refused that email and
     password" (seen 2026-12-14). The fix is to delete the user, create it again with a password, and
     re-run step 2's marker update (deleting the user removes the marker too);
   - tick **Auto Confirm User**.
2. Dashboard → SQL editor, run this once. It marks the account as an assistant. Only the service
   role and the dashboard can write `raw_app_meta_data`; a user can't mark themselves.

   ```sql
   update auth.users
   set raw_app_meta_data = raw_app_meta_data || '{"kind":"assistant"}'
   where email = '<that email>';
   ```

   It should report one row updated. Without the marker, setup stops with "This account isn't
   marked as an assistant".

## 3. Install

Needs Node ≥ 22.18 (the server runs TypeScript directly, with no build step).

From the repo root:

```sh
npm ci
npm ci --ignore-scripts --prefix mcp
```

`mcp/` has its own `package.json` and lockfile. `--ignore-scripts` is deliberate: the MCP
dependency runs with your Keychain access, so no install script runs.

## 4. Connect the assistant

1. In the app, signed in as the owner: home page → **Connect an assistant**. Copy the link. It is
   single-use and expires.
2. In a Terminal, with the project's public values (replace `/ABS/PATH/TO/repo`, as in §5). The
   anon key and URL are public; the setup command never asks for a service-role key.

   ```sh
   DG_SUPABASE_URL=https://wcbjuobzeursmomcoefw.supabase.co \
   DG_SUPABASE_ANON_KEY=<the project's anon key> \
   DG_APP_URL=https://dinner-and-groceries-nr55phmu6q-uc.a.run.app \
   node --import /ABS/PATH/TO/repo/mcp/register.mjs /ABS/PATH/TO/repo/mcp/setup.ts
   ```

   | Env var | Meaning |
   |---|---|
   | `DG_SUPABASE_URL` | Supabase API URL |
   | `DG_SUPABASE_ANON_KEY` | Public anon key (Dashboard → Project Settings → API) |
   | `DG_APP_URL` | The app's URL, used for links in tool results |
   | `DG_KEYCHAIN_SERVICE` | Optional; default `dinner-and-groceries-mcp`. Setup and the server must agree. |

3. It asks for, in order: the assistant's **email**, its **password** (hidden), the **invite
   link**, and a **display name** (default `Claude (laptop)`). It stores the sign-in in the
   Keychain and files the request. It ends with
   `Ask the household owner to approve '<name>' on the Household page.`
4. As the owner: **Household** page (`/household`) → approve the request.
5. **Restart the MCP client** (Claude Code, Claude desktop). A server that started *before setup
   stored the credentials* keeps answering "Run the setup command first…" until it is restarted;
   it deliberately doesn't retry setup failures. Approval doesn't need a restart: membership is
   checked on every call, so before approval the server answers `NOT_A_MEMBER` and starts working
   on the next call once you approve.
6. Make one tool call (for example, ask Claude to list the week). **A successful call is the
   check that the assistant can still sign in with email and password.** Re-run it after any
   change to prod auth settings (§7). If it comes back refused after such a change, see §7.

**Never create the Keychain items by hand.** Only the setup command writes them, base64-encoded,
through stdin. An item made with `security add-generic-password … -w <plaintext>` has the wrong
encoding for the server to read, and puts the secret in `argv`, where other processes can see it.

**Recovery.** If setup ends with "This assistant already belongs to a household or has a request
waiting. Its sign-in is saved. …", that is not a failure, and setup exits 0: the sign-in **is**
saved. Ask the owner to approve the request on the Household page if they haven't, then restart
the MCP client. There's no need to run setup again.

Running setup again later (a new password, say, or after "The assistant's sign-in was refused")
deletes the stored session first, so the new credentials are used. It still asks for an invite
link, but **any earlier 'Connect an assistant' link will do**, even a used or expired one: for an
assistant that already belongs to the household, the request is answered before the invite is
checked, and the run ends with the message above. Restart the MCP client afterwards.

Setup needs a person at a terminal. If its input ends early (Ctrl-D, or no terminal), it stops
with "Setup stopped: the input ended…", stores nothing, and exits 1.

## 5. Register the server with your Claude clients

Use **absolute** paths. The clients launch the server from an arbitrary directory. Replace
`/ABS/PATH/TO/repo`, and use the same `DG_*` values as §4.

**Claude Code:**

```sh
claude mcp add dinner-and-groceries --scope user \
  --env DG_SUPABASE_URL=https://wcbjuobzeursmomcoefw.supabase.co \
  --env DG_SUPABASE_ANON_KEY=<the project's anon key> \
  --env DG_APP_URL=https://dinner-and-groceries-nr55phmu6q-uc.a.run.app \
  -- node --import /ABS/PATH/TO/repo/mcp/register.mjs /ABS/PATH/TO/repo/mcp/server.ts
```

**Claude desktop**, in `~/Library/Application Support/Claude/claude_desktop_config.json`, under
`mcpServers` (merge it with what's there):

```json
{
  "mcpServers": {
    "dinner-and-groceries": {
      "command": "node",
      "args": [
        "--import",
        "/ABS/PATH/TO/repo/mcp/register.mjs",
        "/ABS/PATH/TO/repo/mcp/server.ts"
      ],
      "env": {
        "DG_SUPABASE_URL": "https://wcbjuobzeursmomcoefw.supabase.co",
        "DG_SUPABASE_ANON_KEY": "<the project's anon key>",
        "DG_APP_URL": "https://dinner-and-groceries-nr55phmu6q-uc.a.run.app"
      }
    }
  }
}
```

If `node` isn't on the desktop app's `PATH` (version managers), use the full path from
`which node`. Restart each client after registering it.

The server's logs go to **stderr** (the client's MCP log), never stdout, which carries the
protocol. On start it logs `Starting: Supabase at <origin>, Keychain service "<name>"`. If tools
can't reach the app, check that line first for a wrong `DG_SUPABASE_URL`.

A failure is logged by class, HTTP status and error code only, with the cause in brackets, for
example `Couldn't start the assistant's session: ServiceUnavailableError cause=(AuthApiError
status=429 code=over_request_rate_limit)`. A `status=0` or `TypeError` cause is the network or a
wrong URL, a 5xx is Supabase, and a 429 is a rate limit. **A sign-in refused with
`status=401` right after you changed `DG_SUPABASE_ANON_KEY` means the key is wrong, not the
password: fix the key and restart; don't rerun setup.** A refused password is `status=400`.

### What the tool messages mean

| Message | Meaning | What to do |
|---|---|---|
| "Run the setup command first: see docs/runbooks/mcp-companion.md" | No sign-in in the Keychain, or the Keychain couldn't be read (locked, `security` failed). | Unlock the Keychain if needed, run §4, then **restart the MCP client**. |
| "The assistant's sign-in was refused; run setup again" | The app rejected the stored email and password (changed, banned or deleted user). | Check the user in the dashboard, run setup again, then restart the MCP client. |
| "Can't reach Dinner & Groceries right now; try again shortly" | Network or the Supabase URL. This one is retried on the next call. | Wait and retry. If it persists, check the `Starting:` line in the MCP log for the wrong host. |
| "This assistant isn't an approved member of a household. Ask the household owner to approve it on the Household page." (`NOT_A_MEMBER`) | The request is waiting, was denied, or the owner removed the assistant. Takes effect on the next call. | Owner: approve it on `/household`. After a removal, redo §4 with a new invite. |
| "The assistant lost its session and couldn't sign in again. Restart the MCP client; if it then says the sign-in was refused, run the setup command again." (`NOT_SIGNED_IN`) | The session was dropped mid-run (a revoked refresh token, say). The server normally signs in again with the stored password, once, without telling you; this message means that didn't help. If the sign-in itself is refused, you see the refused message above instead. | Restart the MCP client. If it then says the sign-in was refused, run §4's setup again, then restart. |
| "Something went wrong talking to the app. Try again." | An unexpected error in the server's own plumbing. The server logs only its class and status to stderr, never the text. | Retry. If it repeats, read the MCP log. |
| "Something went wrong reading from the app. Try again." (`READ_FAILED`) | A read tool hit an unexpected error. | Retry. If it repeats, read the MCP log. |
| "Something went wrong saving to the app. Try again." (`WRITE_FAILED`) | A write tool hit an unexpected error or the save was refused. Check in the app whether the change landed before retrying. | Retry. If it repeats, read the MCP log. |
| "No recipe with that id in this household." | The id is wrong or belongs to another household. | Ask Claude to list recipes and use an id from the result. |
| "week_start must be a real date, written YYYY-MM-DD." | A bad date was passed. | Ask again with a real date. |
| "ingredients_text and method_text replace the recipe's. To keep them, send the text get_recipe returned." | An update would have blanked a recipe's text. It was refused. | Have Claude call `get_recipe` and send its text back with the edit. |

**Messages the setup command prints.** Each one ends the run. What it leaves in the Keychain
depends on how far the run got:

- **Nothing changed:** the empty-prompt messages, "That isn't an invite link…", "The display name
  must be…" and "Setup stopped: the input ended…". These are checked before the Keychain is
  touched, so whatever was stored before is still there.
- **Partly written:** `KEYCHAIN_FAILED`. The write failed part-way, so the old session may be gone
  and the new email and password only partly saved. Unlock the Keychain and run setup again.
- **The new email and password saved, the old session deleted, no new session:**
  `SIGN_IN_REFUSED`, and "Can't reach Dinner & Groceries…" during sign-in. A running server
  loses its session too, and signs in again with what was saved. Fix the cause, run setup again,
  then restart the MCP client.
- **The new email, password and session saved, but no request filed:** `BAD_INVITE`, "This account
  isn't marked as an assistant…" and "Something went wrong talking to the app…" (that last one
  saves a session only if the sign-in itself worked).
- **Everything saved:** "This assistant already belongs to a household…" (exit 0) and the success
  line.

| Message | Meaning |
|---|---|
| "Enter the assistant account's email." / "Enter the assistant account's password." | The prompt was left empty. |
| "That isn't an invite link. Paste the whole 'Connect an assistant' link the owner shared." | The link wasn't parseable. Copy it whole from the app. |
| "The display name must be 1 to 60 characters." | Pick a shorter or non-empty name. |
| "Couldn't use the macOS Keychain. Unlock it, then run setup again: see docs/runbooks/mcp-companion.md" (`KEYCHAIN_FAILED`) | The Keychain is locked or `security` failed. Unlock it and run setup again. |
| "The app refused that email and password. Check them, then run setup again." (`SIGN_IN_REFUSED`) | Wrong credentials, the user is banned or deleted, or **the user was created without a password** (§2 step 1). Check the user in the dashboard. A password-less user must be deleted and created again. |
| "That invite link is invalid, expired, used, or not an assistant invite. Ask the owner for a new 'Connect an assistant' link." (`BAD_INVITE`) | Get a fresh link from the owner. |
| "This assistant already belongs to a household or has a request waiting. Its sign-in is saved. If the owner has approved it, restart your MCP client; otherwise ask them to approve it on the Household page." | Not a failure (exit 0). See Recovery in §4. |
| "This account isn't marked as an assistant. See the runbook." | Run §2 step 2's `update auth.users` for this email. |
| "Something went wrong talking to the app. Try again, or see docs/runbooks/mcp-companion.md" | An unexpected error during setup. Try again. |
| "Setup stopped: the input ended before every question was answered. Nothing was saved; run setup again in a terminal." | The input closed at a prompt (Ctrl-D, or no terminal). Run it again in a Terminal. |
| "Ask the household owner to approve '<name>' on the Household page." | Success. Do §4 steps 4 and 5. |

## 6. Revoke

0. **First, snapshot what the assistant did (read-only).** Remove nulls its attribution:
   `created_by` on dishes, `proposed_by` on proposals, and `member_id` on comments and events. It
   also deletes its reactions. After that, nothing says which rows it wrote, and recipes have no
   history yet (#275). Find its member id on `/household`, or in the prod SQL editor:

   ```sql
   select id, display_name from public.members where role = 'assistant';
   ```

   Then run this in the prod SQL editor, with that id in all four places:

   ```sql
   -- Read-only: what the assistant created, before Remove nulls the attribution.
   select 'dish' as kind, id, title, created_at from public.dishes where created_by = '<assistant member id>'
   union all
   select 'proposal', id, note, created_at from public.proposals where proposed_by = '<assistant member id>'
   union all
   select 'comment', id, body, created_at from public.comments where member_id = '<assistant member id>'
   union all
   select 'event:' || event_type, id, payload::text, created_at from public.events where member_id = '<assistant member id>'
   order by created_at;
   ```

   **Save the output** (download it as CSV) somewhere outside the app. It is the only record of
   what to check or clean up once the assistant is removed.
1. Owner: **Household** (`/household`) → **Remove** the assistant. This takes effect on its next
   call.
2. Optional, if you doubt the account or the laptop: Dashboard → Authentication → Users → the
   assistant → **Ban user** (or delete it). A ban also stops its refresh token, and refuses the
   server's password sign-in.

   **Remove is the immediate stop; a ban alone is not: the current access token keeps member
   access until it expires.**
3. On the laptop, delete the three Keychain items (service `dinner-and-groceries-mcp`, or your
   `DG_KEYCHAIN_SERVICE`):

   ```sh
   security delete-generic-password -s dinner-and-groceries-mcp -a email
   security delete-generic-password -s dinner-and-groceries-mcp -a password
   security delete-generic-password -s dinner-and-groceries-mcp -a session
   ```

4. Remove the server from your clients (`claude mcp remove dinner-and-groceries`, and the desktop
   JSON entry).

To bring it back later: new invite, then §4 (and §2 again if you deleted the user).

## 7. Prod auth decision and post-deploy checks

**Post-deploy checks.** After PR 3's migrations reach prod, and **before** creating the account in
§2, run these read-only checks in the prod SQL editor:

```sql
-- The §2 marker update runs as postgres and must be able to read auth.users.
select has_table_privilege('postgres','auth.users','select');  -- expect t
-- consume_invite must not be callable by signed-in users or anonymous callers.
select has_function_privilege('authenticated','public.consume_invite(text)','execute'); -- expect f
select has_function_privilege('anon','public.consume_invite(text)','execute');          -- expect f
-- Members can't change who owns a household.
select has_column_privilege('authenticated','public.households','owner_id','UPDATE'); -- expect f
```

Then look at the two policies changed by `20261201130000`:

```sql
select polrelid::regclass, polname, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
from pg_policy where polname in ('households_update', 'members_delete');
```

Match the expectations **by meaning, not exact text** (Postgres reformats expressions, so spacing,
parentheses and casing differ):

- `households_update` (on `households`) excludes assistants (`not is_household_assistant()`) in
  both its `using` and `with check` expressions.
- `members_delete` (on `members`) stops a user deleting their own membership row
  (`user_id <> auth.uid()`, which Postgres may print as `( SELECT auth.uid())`) in its `using`
  expression.

If any result is off, stop, and don't create the assistant.

### Owner decision: email sign-up on prod

**Recommendation: leave prod as it is today.** Email sign-up already requires email confirmation
(spec R6), and a stray account can only create its own isolated household, with no access to yours.
The durable fix is tracked in **#317**: a before-user-created auth hook that allows email sign-ups
only for allow-listed domains.

The spec wanted email sign-up off while keeping new Google sign-ups and the assistant's email and
password login. **Hosted Supabase has no single toggle that does only that.** The two that exist
each cost something:

| Setting | What it blocks | The cost |
|---|---|---|
| Dashboard → Authentication → **Allow new users to sign up** (global; `[auth] enable_signup`) | **All** new users, Google included. | You can't onboard future family members through invites. |
| Dashboard → Authentication → Providers → **Email** → disable the provider (locally `[auth.email] enable_signup` is the provider-level flag) | Email sign-up **and email login**. | The assistant can't sign in; existing email users are locked out too. |

If the owner still chooses a toggle:

1. Make the change in the dashboard only. **Never run `supabase config push`**: it would overwrite
   other prod auth settings from the local file. Local `supabase/config.toml` keeps sign-up **on**
   because the E2E seed signs users up by email.
2. Verify straight away:
   - **An existing user's Google sign-in works.** Sign in with Google as a current member and
     reach the app. This is required after *any* auth change.
   - A `signUp` with a new email and password is refused (an error such as "Signups not
     allowed", and no new user in the dashboard).
   - With the global toggle off, expect a brand-new Google account to be refused as well. That is
     the cost above, not a fault.
   - Once the assistant exists (§4 step 6), a tool call still succeeds. **If email sign-in for the
     assistant is refused after a change, you disabled the Email provider; turn it back on.**
3. To undo, flip the same setting back and repeat the existing-user Google check.
