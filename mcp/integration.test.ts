// @vitest-environment node
/**
 * The MCP server against the real LOCAL Supabase stack (issue #300): an owner
 * connects an assistant through the setup flow, approves it, and the assistant
 * uses every kind of tool through the real SDK, under RLS. Then the owner removes
 * it and it is turned away.
 *
 * Skipped unless `DG_INTEGRATION=1`. Needs, from `npx supabase status -o env`:
 *   DG_SUPABASE_URL=$API_URL  DG_SUPABASE_ANON_KEY=$ANON_KEY
 *   E2E_SUPABASE_SERVICE_ROLE_KEY=<the local stack's service-role key>
 *
 * LOCAL STACK ONLY. The service-role key is used for one admin call: marking the
 * new account as an assistant, which only the service role can do. Everything
 * else runs as a signed-in user. Any URL that isn't on this machine is refused.
 * Every user, household and dish name is unique to the run, so reruns and other
 * specs sharing the stack are unaffected.
 */
import { randomUUID } from "node:crypto";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@supabase/supabase-js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { approveRequest, removeMember } from "@/app/household/household-core";
import { createHousehold, generateInvite } from "@/app/join/actions-core";
import type { Database } from "@/lib/database.types";
import { saveRecipe } from "@/lib/recipes/save-recipe";

import { createAssistantClient } from "./client";
import type { DbClient } from "./client";
import type { McpConfig } from "./config";
import { createMcpServer } from "./register-tools";
import { MemoryStore } from "./secret-store";
import { runSetup } from "./setup-flow";
import { NOT_A_MEMBER, NOT_FOUND_RECIPE, buildContext } from "./tools/context";
import { KEEP_TEXT_ERROR, NO_CHIPS_WARNING } from "./tools/write-tools";

const ENABLED = process.env.DG_INTEGRATION === "1";
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);
const APP_URL = "http://localhost:3000";
const RUN = randomUUID().slice(0, 8);

/** No stored session and no refresh timer: the people in this test. */
const STATELESS = { auth: { persistSession: false, autoRefreshToken: false } } as const;

function env(name: string) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`integration: set ${name} (see the header of this file)`);
  return value;
}

/** Throws with the step's name: the raw error is fine here, it's a test log. */
function must<R extends { error: unknown; data: unknown }>(
  step: string,
  result: R,
): NonNullable<R["data"]> {
  if (result.error || result.data == null) {
    throw new Error(`integration: ${step} failed: ${JSON.stringify(result.error)}`);
  }
  return result.data as NonNullable<R["data"]>;
}

type Person = { client: DbClient; userId: string; email: string; password: string };

describe.skipIf(!ENABLED)("MCP server against the local stack", () => {
  let config: McpConfig;
  let owner: Person;
  let ownerMemberId: string;
  let assistantUserId: string;
  let assistant: DbClient;
  let mcp: Client;
  let closeServer: () => Promise<void>;
  let foreignDishId: string;

  async function signUp(label: string): Promise<Person> {
    const email = `mcp-it-${label}-${RUN}@example.test`;
    const password = `Mcp-${randomUUID()}`;
    const client = createClient<Database>(config.supabaseUrl, config.anonKey, STATELESS);
    const data = must("signUp", await client.auth.signUp({ email, password }));
    return { client, userId: data.user!.id, email, password };
  }

  async function newHousehold(person: Person, name: string) {
    const created = await createHousehold(person.client, {
      name,
      displayName: `Owner ${RUN}`,
    });
    if (!created.ok) throw new Error(`integration: createHousehold: ${created.error}`);
    const member = must(
      "owner member",
      await person.client.from("members").select("id").eq("user_id", person.userId).single(),
    );
    return { householdId: created.householdId, memberId: member.id };
  }

  /** Calls a tool through the SDK, as an MCP client would. */
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = (await mcp.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: { type: string; text: string }[];
    };
    const text = result.content[0].text;
    if (result.isError) return { ok: false as const, error: text };
    return { ok: true as const, data: JSON.parse(text) };
  }

  async function callOk(name: string, args: Record<string, unknown> = {}) {
    const result = await call(name, args);
    if (!result.ok) throw new Error(`integration: ${name} answered: ${result.error}`);
    return result.data;
  }

  beforeAll(async () => {
    config = {
      supabaseUrl: env("DG_SUPABASE_URL"),
      anonKey: env("DG_SUPABASE_ANON_KEY"),
      appUrl: APP_URL,
      keychainService: "unused-memory-store",
    };
    const { hostname } = new URL(config.supabaseUrl);
    if (!LOCAL_HOSTS.has(hostname)) {
      throw new Error(`integration: refusing ${hostname}: local Supabase stack only`);
    }

    // 1. An owner, a household and an assistant invite.
    owner = await signUp("owner");
    const home = await newHousehold(owner, `MCP it ${RUN}`);
    ownerMemberId = home.memberId;
    const invite = await generateInvite(owner.client, {
      householdId: home.householdId,
      createdBy: owner.userId,
      kind: "assistant",
    });
    if (!invite.ok) throw new Error(`integration: generateInvite: ${invite.error}`);

    // 2. The assistant account, marked by the service role, runs setup.
    const robot = await signUp("assistant");
    assistantUserId = robot.userId;
    const admin = createClient<Database>(
      config.supabaseUrl,
      env("E2E_SUPABASE_SERVICE_ROLE_KEY"),
      STATELESS,
    );
    must(
      "mark as assistant",
      await admin.auth.admin.updateUserById(robot.userId, {
        app_metadata: { kind: "assistant" },
      }),
    );

    const store = new MemoryStore();
    const answers: Record<string, string> = {
      email: robot.email,
      link: `${APP_URL}/join/${invite.token}`,
      name: `Claude (it ${RUN})`,
    };
    const said: string[] = [];
    const warned: string[] = [];
    const code = await runSetup(
      {
        ask: async (question) =>
          answers[Object.keys(answers).find((key) => question.toLowerCase().includes(key))!],
        askSecret: async () => robot.password,
        say: (line) => said.push(line),
        warn: (line) => warned.push(line),
      },
      { store, connect: () => createAssistantClient(config, store) },
    );
    expect({ code, warned }).toEqual({ code: 0, warned: [] });
    expect(said).toContain(
      `Ask the household owner to approve 'Claude (it ${RUN})' on the Household page.`,
    );

    // 3. The owner approves it.
    const request = must(
      "pending request",
      await owner.client
        .from("assistant_requests")
        .select("id")
        .eq("user_id", robot.userId)
        .is("decision", null)
        .single(),
    );
    const approved = await approveRequest(owner.client, request.id);
    if (!approved.ok) throw new Error(`integration: approve: ${approved.error}`);

    // 4. A second household, with a dish of its own.
    const neighbour = await signUp("neighbour");
    await newHousehold(neighbour, `MCP it other ${RUN}`);
    const saved = await saveRecipe(neighbour.client, {
      title: `MCP foreign dish ${RUN}`,
      ingredientsText: "1 onion",
      methodText: "1. Chop the onion.",
    });
    if (!saved.ok) throw new Error(`integration: foreign dish: ${saved.error}`);
    foreignDishId = saved.dishId;

    // 5. The server, as the assistant, from the session setup stored.
    assistant = await createAssistantClient(config, store);
    const server = createMcpServer(() => buildContext(assistant, APP_URL));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    mcp = new Client({ name: "integration", version: "0.0.0" });
    await server.connect(serverSide);
    await mcp.connect(clientSide);
    closeServer = () => server.close();
  }, 60_000);

  afterAll(async () => {
    await mcp?.close();
    await closeServer?.();
    await assistant?.auth.stopAutoRefresh();
  });

  // In the app's canonical form (steps numbered through the phases), so the text
  // comes back exactly as sent.
  // With [[...]] chips, so the round trip also proves they survive the database (#333).
  const METHOD =
    "## Prep\n1. Chop [[1 onion]].\n2. Soften it in [[2 tbsp butter]].\n\n## Cook\n3. Simmer for 10 minutes.";
  let dishId: string;

  it("saves a recipe and reads its method back", async () => {
    const created = await callOk("save_recipe", {
      title: `MCP soup ${RUN}`,
      ingredients_text: "1 onion\n2 tbsp butter",
      method_text: METHOD,
    });
    dishId = created.id;
    expect(created.url).toBe(`${APP_URL}/recipes/${dishId}`);
    expect(created.warnings).toBeUndefined();

    const recipe = await callOk("get_recipe", { id: dishId });

    expect(recipe.title).toBe(`MCP soup ${RUN}`);
    expect(recipe.methodText).toBe(METHOD);
  });

  it("saves a recipe whose steps have no chips, and says so", async () => {
    const created = await callOk("save_recipe", {
      title: `MCP chipless soup ${RUN}`,
      ingredients_text: "1 onion",
      method_text: "1. Chop the onion.",
    });

    expect(created.warnings).toEqual([NO_CHIPS_WARNING]);
  });

  it("proposes it for this week, as the assistant", async () => {
    await callOk("propose_dish", { dish_id: dishId, note: `from the MCP ${RUN}` });

    const week = await callOk("get_week");

    const proposal = week.proposals.find((p: { dishId: string }) => p.dishId === dishId);
    expect(proposal).toMatchObject({
      title: `MCP soup ${RUN}`,
      proposer: `Claude (it ${RUN})`,
      proposerIsAssistant: true,
    });
  });

  it("adds a grocery item and finds it on the list", async () => {
    const name = `mcp item ${RUN}`;
    await callOk("add_grocery_item", { name, quantity: 2, unit: "tins" });

    const list = await callOk("get_grocery_list");

    const items = list.sections.flatMap((s: { items: { name: string }[] }) => s.items);
    expect(items).toContainEqual(expect.objectContaining({ name, quantity: 2, unit: "tins" }));
  });

  it("can't see another household's dish", async () => {
    expect(await call("get_recipe", { id: foreignDishId })).toEqual({
      ok: false,
      error: NOT_FOUND_RECIPE,
    });

    const recipes = await callOk("list_recipes", { limit: 50 });
    const ids = recipes.recipes.map((r: { id: string }) => r.id);
    expect(ids).toContain(dishId);
    expect(ids).not.toContain(foreignDishId);
  });

  it("can't read the household's invites", async () => {
    const { data, error } = await assistant.from("invites").select("id");

    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  // The update semantics rest on the SQL: the dish row is replaced wholesale,
  // tags coalesce, steps keep their ids by body. Prove them against the real RPC.
  it("updates a recipe, keeping what the update leaves out, and refuses a wipe", async () => {
    const created = await callOk("save_recipe", {
      title: `MCP stew ${RUN}`,
      ingredients_text: "## Base\n1 onion\n2 carrots\n\n## Finish\n1 lemon",
      method_text: METHOD,
      servings: "4 bowls",
      source_url: "https://example.test/stew",
      prep_minutes: 10,
      cook_minutes: 40,
      total_minutes: 50,
      tags: ["winter", `mcp-${RUN}`],
    });
    const id: string = created.id;
    const tags = async () =>
      must("tags", await assistant.from("dishes").select("tags").eq("id", id).single()).tags;
    const stepIds = async () =>
      must("steps", await assistant.from("dish_steps").select("id").eq("dish_id", id))
        .map((row: { id: string }) => row.id)
        .sort();
    const before = await callOk("get_recipe", { id });
    const stepsBefore = await stepIds();
    expect(stepsBefore).toHaveLength(3);

    // Only the title changes; the texts go back as get_recipe gave them.
    const updated = await callOk("save_recipe", {
      id,
      title: `MCP stew renamed ${RUN}`,
      ingredients_text: before.ingredientsText,
      method_text: before.methodText,
    });
    expect(updated).toEqual({ id, url: `${APP_URL}/recipes/${id}` });

    const after = await callOk("get_recipe", { id });
    expect(after).toEqual({ ...before, title: `MCP stew renamed ${RUN}` });
    expect(after).toMatchObject({
      servings: "4 bowls",
      sourceUrl: "https://example.test/stew",
      prepMinutes: 10,
      cookMinutes: 40,
      totalMinutes: 50,
    });
    expect(await tags()).toEqual(["winter", `mcp-${RUN}`]);
    expect(await stepIds()).toEqual(stepsBefore);

    // Blank texts over a recipe that has some: refused, and nothing changes.
    for (const wipe of [
      { ingredients_text: "", method_text: before.methodText },
      { ingredients_text: before.ingredientsText, method_text: "" },
    ]) {
      expect(await call("save_recipe", { id, title: "Wiped", ...wipe })).toEqual({
        ok: false,
        error: KEEP_TEXT_ERROR,
      });
    }
    expect(await callOk("get_recipe", { id })).toEqual(after);
    expect(await tags()).toEqual(["winter", `mcp-${RUN}`]);
    expect(await stepIds()).toEqual(stepsBefore);
  });

  it("is turned away once the owner removes it", async () => {
    const member = must(
      "assistant member",
      await owner.client.from("members").select("id").eq("user_id", assistantUserId).single(),
    );
    const removed = await removeMember(owner.client, {
      memberId: member.id,
      selfMemberId: ownerMemberId,
    });
    expect(removed).toEqual({ ok: true });

    expect(await buildContext(assistant, APP_URL)).toEqual({ ok: false, error: NOT_A_MEMBER });
    expect(await call("get_grocery_list")).toEqual({ ok: false, error: NOT_A_MEMBER });
  });
});
