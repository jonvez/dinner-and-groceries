import { describe, expect, it, vi } from "vitest";

import { seedAssistantRequest } from "./assistant";

/**
 * The helper holds the one service-role key in the E2E suite, so it must refuse
 * to send it (or anything else) to a Supabase that isn't on this machine.
 */
describe("seedAssistantRequest", () => {
  it.each([
    "https://example.supabase.co",
    "http://127.0.0.1.example.test:54321",
    "http://localhost.example.test:54321",
  ])("refuses %s before making any request", async (url) => {
    // Stubbed so that even a broken guard sends nothing off this machine.
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("network disabled in this test"));

    await expect(
      seedAssistantRequest({
        url,
        anonKey: "anon",
        serviceRoleKey: "service",
        inviteToken: "token",
        displayName: "Claude (e2e)",
      }),
    ).rejects.toThrow(/local Supabase stack only/);

    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });
});
