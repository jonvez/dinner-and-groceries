/**
 * The setup command's steps: ask for the assistant account's sign-in and the
 * owner's invite link, keep the sign-in in the Keychain, and ask to join the
 * household. The owner then approves the request on the Household page.
 *
 * Everything the user types is checked before anything is stored or sent, so a
 * `22023` from the request means the invite, not the display name. Nothing
 * printed ever includes the password, the invite token or raw error text.
 */
import { parseInviteToken } from "@/lib/invites/url";

import { ServiceUnavailableError, SetupRequiredError } from "./client";
import type { DbClient } from "./client";
import { KeychainError } from "./secret-store";
import type { SecretStore } from "./secret-store";

export const DEFAULT_DISPLAY_NAME = "Claude (laptop)";
const MAX_NAME_CHARS = 60;
const RUNBOOK = "docs/runbooks/mcp-companion.md";

export const NO_EMAIL = "Enter the assistant account's email.";
export const NO_PASSWORD = "Enter the assistant account's password.";
export const BAD_LINK =
  "That isn't an invite link. Paste the whole 'Connect an assistant' link the owner shared.";
export const BAD_NAME = `The display name must be 1 to ${MAX_NAME_CHARS} characters.`;
export const KEYCHAIN_FAILED = `Couldn't use the macOS Keychain. Unlock it, then run setup again: see ${RUNBOOK}`;
export const SIGN_IN_REFUSED =
  "The app refused that email and password. Check them, then run setup again.";
export const BAD_INVITE =
  "That invite link is invalid, expired, used, or not an assistant invite. Ask the owner for a new 'Connect an assistant' link.";
/**
 * Not a failure: the sign-in is saved, and a rerun by an approved assistant (a
 * new password, a lost session) always ends here. Printed as a normal line,
 * with exit 0.
 */
export const ALREADY_REQUESTED =
  "This assistant already belongs to a household or has a request waiting. Its sign-in is saved. If the owner has approved it, restart your MCP client; otherwise ask them to approve it on the Household page.";
export const NOT_AN_ASSISTANT = "This account isn't marked as an assistant. See the runbook.";
export const REQUEST_FAILED = `Something went wrong talking to the app. Try again, or see ${RUNBOOK}`;
export const INPUT_ENDED =
  "Setup stopped: the input ended before every question was answered. Nothing was saved; run setup again in a terminal.";

export type SetupIo = {
  ask(question: string): Promise<string>;
  /** Asks without echoing the answer. */
  askSecret(question: string): Promise<string>;
  say(line: string): void;
  warn(line: string): void;
};

export type SetupDeps = {
  store: SecretStore;
  /** Signs in with what is in `store` (`createAssistantClient`). */
  connect: () => Promise<DbClient>;
};

/** The segment an invite link (`<origin>/join/<token>`) ends with. */
const JOIN_SEGMENT = "join";

/**
 * The token from an invite link, or from a bare token. The URL is parsed first,
 * so `..` segments, a query and a fragment are dealt with before the token is.
 */
export function inviteTokenFromLink(link: string): string | null {
  const text = link.trim();
  let segments: string[];
  try {
    segments = new URL(text).pathname.split("/");
  } catch {
    segments = text.split(/[?#]/)[0].split("/");
  }
  segments = segments.filter((segment) => segment !== "");
  if (segments.length > 1 || URL.canParse(text)) {
    if (segments.length < 2 || segments.at(-2) !== JOIN_SEGMENT) return null;
  }
  return parseInviteToken(segments.at(-1));
}

/** Postgres's `length()` counts characters; `.length` counts UTF-16 units. */
function charCount(text: string) {
  return [...text].length;
}

/** The request's SQLSTATE decides; its text is never shown. */
function requestErrorMessage(error: { code?: string }) {
  switch (error.code) {
    case "22023":
      return BAD_INVITE;
    case "23505":
      return ALREADY_REQUESTED;
    case "42501":
      return NOT_AN_ASSISTANT;
    default:
      return REQUEST_FAILED;
  }
}

function signInErrorMessage(error: unknown) {
  if (error instanceof SetupRequiredError) return SIGN_IN_REFUSED;
  if (error instanceof ServiceUnavailableError) return error.message;
  if (error instanceof KeychainError) return KEYCHAIN_FAILED;
  return REQUEST_FAILED;
}

type Answers = { email: string; password: string; token: string; displayName: string };

/** Asks each question in turn; the first bad answer stops it, with its message. */
async function askAll(io: SetupIo): Promise<Answers | string> {
  const email = (await io.ask("Assistant account email: ")).trim();
  if (email === "") return NO_EMAIL;

  const password = await io.askSecret("Assistant account password: ");
  if (password === "") return NO_PASSWORD;

  const token = inviteTokenFromLink(await io.ask("Invite link (from 'Connect an assistant'): "));
  if (token === null) return BAD_LINK;

  const displayName =
    (await io.ask(`Display name [${DEFAULT_DISPLAY_NAME}]: `)).trim() || DEFAULT_DISPLAY_NAME;
  if (charCount(displayName) > MAX_NAME_CHARS) return BAD_NAME;

  return { email, password, token, displayName };
}

/** Runs setup; returns the exit code. */
export async function runSetup(io: SetupIo, deps: SetupDeps): Promise<number> {
  let answers: Answers | string;
  try {
    answers = await askAll(io);
  } catch {
    // A prompt fails only when its input has ended (EOF, Ctrl-D).
    io.warn(INPUT_ENDED);
    return 1;
  }
  if (typeof answers === "string") {
    io.warn(answers);
    return 1;
  }

  try {
    // A session left by an earlier setup could belong to another account, and
    // would be reused instead of signing in with what was just typed.
    await deps.store.delete("session");
    await deps.store.set("email", answers.email);
    await deps.store.set("password", answers.password);
  } catch {
    io.warn(KEYCHAIN_FAILED);
    return 1;
  }

  let client: DbClient;
  try {
    client = await deps.connect();
  } catch (error) {
    io.warn(signInErrorMessage(error));
    return 1;
  }

  try {
    const { error } = await client.rpc("request_assistant_membership", {
      p_token: answers.token,
      p_display_name: answers.displayName,
    });
    if (error) {
      const message = requestErrorMessage(error);
      if (message === ALREADY_REQUESTED) {
        io.say(message);
        return 0;
      }
      io.warn(message);
      return 1;
    }
  } catch {
    io.warn(REQUEST_FAILED);
    return 1;
  } finally {
    // The session stays in the Keychain for the server; only the timer stops.
    await client.auth.stopAutoRefresh().catch(() => {});
  }

  io.say(
    `Ask the household owner to approve '${answers.displayName}' on the Household page.`,
  );
  return 0;
}
