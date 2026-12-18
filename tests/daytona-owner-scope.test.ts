import assert from "node:assert/strict";
import { test } from "node:test";
import { createSandboxTools } from "../src/trigger/daytona-tools.ts";

class FakeSandbox {
  executed: string[] = [];
  constructor(
    public id: string,
    public name: string,
  ) {}
  state = "started";
  process = {
    executeCommand: async (command: string) => {
      this.executed.push(command);
      return { exitCode: 0, result: "ok" };
    },
  };
}

function fakeClient(sandboxes: FakeSandbox[]) {
  const created: Array<Record<string, unknown>> = [];
  return {
    created,
    client: {
      v0: {
        create: async (params: Record<string, unknown>) => {
          created.push(params);
          const name = typeof params.name === "string" ? params.name : "auto-named";
          const sandbox = new FakeSandbox("sb-" + (sandboxes.length + 1), name);
          sandboxes.push(sandbox);
          return sandbox;
        },
        get: async (id: string) => sandboxes.find((s) => s.id === id) ?? sandboxes[0],
        list: async function* () {
          for (const s of sandboxes) yield s;
        },
        delete: async () => {},
        start: async () => {},
        stop: async () => {},
      },
    },
  };
}

const execute = async (tool: unknown, input: Record<string, unknown>) =>
  (tool as { execute: (i: unknown, o?: unknown) => Promise<unknown> }).execute(input, {
    toolCallId: "t1",
    messages: [],
  });

test("owner-scoped sandboxCreate defaults the name into the owner prefix", async () => {
  const { client, created } = fakeClient([]);
  const tools = createSandboxTools(client as never, { ownerScope: "user_abc" });
  await execute(tools.sandboxCreate, { language: "bash" });
  assert.equal(created[0]?.name, "pa-user_abc-workspace");
});

test("owner-scoped sandboxCreate prefixes and sanitizes an explicit name", async () => {
  const { client, created } = fakeClient([]);
  const tools = createSandboxTools(client as never, { ownerScope: "user_abc" });
  await execute(tools.sandboxCreate, { name: "My Doc!" });
  assert.equal(created[0]?.name, "pa-user_abc-My-Doc");
});

test("unscoped sandboxCreate keeps the previous behavior (no name unless asked)", async () => {
  const { client, created } = fakeClient([]);
  const tools = createSandboxTools(client as never);
  await execute(tools.sandboxCreate, { language: "python" });
  assert.equal("name" in (created[0] ?? {}), false);
});

test("owner-scoped tools run commands in the owner's sandbox", async () => {
  const owned = new FakeSandbox("sb-own", "pa-user_abc-workspace");
  const { client } = fakeClient([owned]);
  const tools = createSandboxTools(client as never, { ownerScope: "user_abc" });
  const out = (await execute(tools.sandboxExec, { sandboxId: "sb-own", command: "ls" })) as { output?: string };
  assert.equal(out.output, "ok");
  assert.deepEqual(owned.executed, ["ls"]);
});

test("owner-scoped tools refuse another user's sandbox", async () => {
  const other = new FakeSandbox("sb-other", "pa-user_xyz-workspace");
  const { client } = fakeClient([other]);
  const tools = createSandboxTools(client as never, { ownerScope: "user_abc" });
  const out = (await execute(tools.sandboxExec, { sandboxId: "sb-other", command: "ls" })) as { error?: string };
  assert.ok(out.error);
  assert.deepEqual(other.executed, []);
});

test("owner-scoped sandboxList only returns the owner's sandboxes", async () => {
  const sandboxes = [
    new FakeSandbox("sb-own", "pa-user_abc-workspace"),
    new FakeSandbox("sb-other", "pa-user_xyz-workspace"),
    new FakeSandbox("sb-legacy", "work"),
  ];
  const { client } = fakeClient(sandboxes);
  const tools = createSandboxTools(client as never, { ownerScope: "user_abc" });
  const out = (await execute(tools.sandboxList, {})) as { sandboxes: Array<{ sandboxId: string }> };
  assert.deepEqual(out.sandboxes.map((s) => s.sandboxId), ["sb-own"]);
});
