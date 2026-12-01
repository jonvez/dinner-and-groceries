/**
 * Seed a PENDING assistant request against the LOCAL Supabase stack (issue
 * #294): sign up a password user, mark it as an assistant account, and redeem an
 * assistant invite as that user.
 *
 * LOCAL STACK ONLY, and this is the ONLY service-role use in e2e. Marking an
 * account (`raw_app_meta_data.kind = 'assistant'`) is something only the service
 * role can do. The key is read from `E2E_SUPABASE_SERVICE_ROLE_KEY` by the
 * caller, is used for that one admin call, and must never reach app code or a
 * committed file. Everything else here runs under RLS as the new user. The
 * helper refuses any URL that isn't on this machine.
 */

import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "node:crypto";

import type { Database } from "@/lib/database.types";

export type AssistantRequestOptions = {
  /** Local Supabase API URL (e.g. http://127.0.0.1:54321). */
  url: string;
  /** Local Supabase anon key. */
  anonKey: string;
  /** Local Supabase service-role key. */
  serviceRoleKey: string;
  /** Token of an unused `assistant` invite. */
  inviteToken: string;
  /** The name the assistant asks to be known by. */
  displayName: string;
};

/** No stored session and no refresh timer: these clients live for one call. */
const STATELESS = {
  auth: { persistSession: false, autoRefreshToken: false },
} as const;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export async function seedAssistantRequest(
  opts: AssistantRequestOptions,
): Promise<{ email: string }> {
  const { hostname } = new URL(opts.url);
  if (!LOCAL_HOSTS.has(hostname)) {
    throw new Error(
      `seed: refusing ${hostname}: this helper is for the local Supabase stack only`,
    );
  }

  const email = `e2e-assistant-${randomUUID().slice(0, 12)}@example.test`;
  const password = `E2e-${randomUUID()}`;
  const assistant = createClient<Database>(opts.url, opts.anonKey, STATELESS);

  const signedUp = await assistant.auth.signUp({ email, password });
  if (signedUp.error || !signedUp.data.user) {
    throw new Error(
      `seed: signUp(${email}) failed: ${signedUp.error?.message ?? "no user"}`,
    );
  }

  const admin = createClient<Database>(opts.url, opts.serviceRoleKey, STATELESS);
  const marked = await admin.auth.admin.updateUserById(signedUp.data.user.id, {
    app_metadata: { kind: "assistant" },
  });
  if (marked.error) {
    throw new Error(`seed: could not mark ${email}: ${marked.error.message}`);
  }

  // Sign in again so the session's token is minted after the marker was set.
  const signedIn = await assistant.auth.signInWithPassword({ email, password });
  if (signedIn.error) {
    throw new Error(`seed: signIn(${email}) failed: ${signedIn.error.message}`);
  }

  const { error } = await assistant.rpc("request_assistant_membership", {
    p_token: opts.inviteToken,
    p_display_name: opts.displayName,
  });
  if (error) {
    throw new Error(`seed: request_assistant_membership failed: ${error.message}`);
  }

  return { email };
}
