import { randomUUID } from "node:crypto";

import { expect, test } from "@playwright/test";

import { seedAssistantRequest } from "../support/assistant";

/**
 * Connecting an assistant, end to end (issue #294): the owner mints an
 * assistant invite on Home, an assistant account redeems it, and the owner
 * approves it on `/household`, sees it badged, and removes it.
 *
 * Project-level `storageState` signs the page in as user A, the seeded owner.
 * The assistant account is new on every attempt (unique email AND display name),
 * so a leftover can't make a retry ambiguous. The `afterEach` removes the
 * assistant even when an assertion fails, so it doesn't linger in the household
 * the other specs share.
 */

// Same well-known, non-secret local defaults as auth.setup.ts.
const LOCAL_URL = "http://127.0.0.1:54321";
const LOCAL_ANON =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZS1kZW1vIiwicm9sZSI6ImFub24iLCJleHAiOjE5ODM4MTI5OTZ9.CRXP1A7WOeoJeXxjNni43kdQwgnWNReilDMblYTn_I0";

let displayName: string;

test.beforeEach(() => {
  displayName = `Claude (e2e) ${randomUUID().slice(0, 8)}`;
});

// Deny a still-pending request, or remove the member. A no-op after a pass.
test.afterEach(async ({ page }) => {
  await page.goto("/household");
  await expect(page.getByRole("list", { name: "Members" })).toBeVisible();

  for (const verb of ["Deny", "Remove"]) {
    const button = page.getByRole("button", { name: `${verb} ${displayName}` });
    if ((await button.count()) > 0) {
      await button.click();
      await expect(button).toHaveCount(0);
    }
  }
});

test("the owner connects an assistant, approves it, sees its badge and removes it", async ({
  page,
}) => {
  // No default for the service-role key: it comes from the env or the test fails.
  const serviceRoleKey = process.env.E2E_SUPABASE_SERVICE_ROLE_KEY;
  if (!serviceRoleKey) {
    throw new Error(
      "E2E_SUPABASE_SERVICE_ROLE_KEY is unset. Export SERVICE_ROLE_KEY from " +
        "`npx supabase status -o env` under that name (local stack only).",
    );
  }

  // 1. The owner mints an assistant invite from Home.
  await page.goto("/");
  await page.getByRole("button", { name: "Connect an assistant" }).click();
  const inviteField = page.locator("#invite-url");
  await expect(inviteField).toHaveValue(/\/join\/[^/]+$/);
  const inviteUrl = new URL(await inviteField.inputValue());
  const inviteToken = inviteUrl.pathname.split("/").pop() ?? "";

  // 2. An assistant account redeems it into a pending request.
  const { email } = await seedAssistantRequest({
    url: process.env.NEXT_PUBLIC_SUPABASE_URL ?? LOCAL_URL,
    anonKey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? LOCAL_ANON,
    serviceRoleKey,
    inviteToken,
    displayName,
  });

  const pending = page.getByRole("region", { name: "Pending assistants" });
  const members = page.getByRole("list", { name: "Members" });
  const assistantRow = members.getByRole("listitem").filter({ hasText: displayName });

  // 3. The owner sees who is asking, by name and email, and approves.
  await page.goto("/household");
  const card = pending.getByRole("listitem").filter({ hasText: displayName });
  await expect(card).toContainText(email);
  await expect(assistantRow).toHaveCount(0);
  await card.getByRole("button", { name: `Approve ${displayName}` }).click();

  // 4. It is now a member, badged, and no longer pending.
  await expect(assistantRow.getByText("Assistant", { exact: true })).toBeVisible();
  await expect(card).toHaveCount(0);

  // 5. One tap removes it, and it stays removed across a reload.
  await assistantRow.getByRole("button", { name: `Remove ${displayName}` }).click();
  await expect(assistantRow).toHaveCount(0);
  await page.reload();
  await expect(members.getByRole("listitem").filter({ hasText: "Alex (E2E)" })).toHaveCount(1);
  await expect(assistantRow).toHaveCount(0);
});
