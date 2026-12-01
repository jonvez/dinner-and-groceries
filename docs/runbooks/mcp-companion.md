# Runbook: the MCP companion (Claude as a household assistant)

For the household owner. It covers creating the assistant account, installing and setting up the
local stdio MCP server, registering it with Claude Code and Claude desktop, revoking it, and
closing email sign-up on prod.

Design: `docs/superpowers/specs/2026-11-11-mcp-companion-design.md`.

Do the steps in order. §7 has checks to run **before** §2 and a sign-up change to make **before**
§2 too.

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
> comment, and update `households`. On the laptop, Claude Code can read the Keychain item and call
> PostgREST directly, so "no delete tools" limits a well-behaved client but is **not** a boundary.
> Mitigations: attribution (`created_by`, events), the owner's Remove control (R3), and dashboard
> ban.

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
     setup in §4, then it lives in the Keychain;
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
2. In a Terminal, from the repo root, with the project's public values. The anon key and URL are
   public; the setup command never asks for a service-role key.

   ```sh
   DG_SUPABASE_URL=https://wcbjuobzeursmomcoefw.supabase.co \
   DG_SUPABASE_ANON_KEY=<the project's anon key> \
   DG_APP_URL=https://dinner-and-groceries-nr55phmu6q-uc.a.run.app \
   node --import ./mcp/register.mjs ./mcp/setup.ts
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
5. **Restart the MCP client** (Claude Code, Claude desktop). A server that started before setup,
   or before approval, keeps answering "Run the setup command first…" until it is restarted. It
   deliberately doesn't retry setup failures.

**Never create the Keychain items by hand.** Only the setup command writes them, base64-encoded,
through stdin. An item made with `security add-generic-password … -w <plaintext>` has the wrong
encoding for the server to read, and puts the secret in `argv`, where other processes can see it.

**Recovery.** If setup says "This assistant already belongs to a household or has a request
waiting", the sign-in **is** saved. Ask the owner to approve the request on the Household page if
they haven't, then restart the MCP client. There's no need to run setup again.

Running setup again later (a new password, say) deletes the stored session first, so the new
credentials are used. Restart the MCP client afterwards.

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

### What the tool messages mean

| Message | Meaning | What to do |
|---|---|---|
| "Run the setup command first: see docs/runbooks/mcp-companion.md" | No sign-in in the Keychain, or the Keychain couldn't be read (locked, `security` failed). | Unlock the Keychain if needed, run §4, then **restart the MCP client**. |
| "The assistant's sign-in was refused; run setup again" | The app rejected the stored email and password (changed, banned or deleted user). | Check the user in the dashboard, run setup again, then restart the MCP client. |
| "Can't reach Dinner & Groceries right now; try again shortly" | Network or the Supabase URL. This one is retried on the next call. | Wait and retry. If it persists, check the `Starting:` line in the MCP log for the wrong host. |
| "This assistant isn't an approved member of a household. Ask the household owner to approve it on the Household page." (`NOT_A_MEMBER`) | The request is waiting, was denied, or the owner removed the assistant. Takes effect on the next call. | Owner: approve it on `/household`. After a removal, redo §4 with a new invite. |
| "The assistant isn't signed in. Run the setup command again." | The session was dropped mid-run. | Run §4's setup, then restart the MCP client. |
| "Something went wrong talking to the app. Try again." / "…reading from the app…" | An unexpected error. The server logs only its class and status to stderr, never the text. | Retry. If it repeats, read the MCP log. |

## 6. Revoke

1. Owner: **Household** (`/household`) → **Remove** the assistant. This takes effect on its next
   call.
2. Optional, if you doubt the account or the laptop: Dashboard → Authentication → Users → the
   assistant → **Ban user** (or delete it). A ban also stops its refresh token.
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

## 7. Prod auth change and post-deploy checks

**Post-deploy checks.** After PR 3's migrations reach prod, and **before** creating the account in
§2, run these read-only checks in the prod SQL editor:

```sql
select has_table_privilege('postgres','auth.users','select');  -- expect t
select proacl from pg_proc where proname = 'consume_invite';   -- expect no authenticated/anon execute
select has_column_privilege('authenticated','public.households','owner_id','UPDATE'); -- expect f
```

Then have the owner look at the two policies changed by `20261201130000`:

```sql
select polname, pg_get_expr(polqual, polrelid), pg_get_expr(polwithcheck, polrelid)
from pg_policy where polname in ('households_update', 'members_delete');
```

- `households_update` should have `and not is_household_assistant()` in both expressions.
- `members_delete` should have `and (user_id <> ( SELECT auth.uid()))` in its `using` expression.

If any result is off, stop, and don't create the assistant.

**Turn email sign-up off on prod.** Without this, anyone can create an email/password user and
use the app. Do it only after the PR 3 security review passes:

1. Dashboard → Authentication → Providers → **Email** → turn **Enable email signup** off (leave
   the Email provider itself on, so the assistant can sign in). Save.
2. **Never run `supabase config push`.** It would overwrite other prod auth settings from the
   local file. Local `supabase/config.toml` keeps sign-up **on** because the E2E seed signs users
   up by email.
3. Verify:
   - a `signUp` with an email and password for a new address is refused (the sign-up request
     returns an error such as "Signups not allowed", and no user appears in the dashboard);
   - Google sign-in still works for a new user (try with an account that isn't a member yet and
     confirm you reach the app's sign-in result, not an error).
   - The assistant can still sign in with email and password.

Do this before §2 so the assistant is the only email/password user created from now on.
