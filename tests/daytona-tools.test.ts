import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SANDBOX_OUTPUT_MAX_CHARS,
  createSandboxTools,
} from "../src/trigger/daytona-tools.ts";
import { collectAttachments, getAttachment, resetAttachments } from "../src/trigger/attachments.ts";
import { TELEGRAM_SYSTEM_PROMPT } from "../src/trigger/telegram.ts";
import { telegramFileUrl } from "../src/trigger/telegram-files.ts";

class FakeSandbox {
  id = "sb-1";
  name = "work";
  state = "started";
  uploads: Array<{ path: string; bytes: Uint8Array }> = [];
  commands: string[] = [];
  clicks: unknown[] = [];
  fs = {
    listFiles: async () => [{ name: "a.txt", path: "a.txt", size: 3, isDir: false }],
    downloadFile: async (_path: string) => Buffer.from("signed-bytes"),
    uploadFile: async (file: Buffer, remotePath: string) => { this.uploads.push({ path: remotePath, bytes: file }); },
  };
  process = {
    executeCommand: async (command: string) => { this.commands.push(command); return { exitCode: 0, result: "x".repeat(SANDBOX_OUTPUT_MAX_CHARS + 5000) }; },
    codeRun: async () => ({ exitCode: 0, result: "ran" }),
  };
  computerUse = {
    start: async () => ({ message: "started" }),
    stop: async () => ({ message: "stopped" }),
    getStatus: async () => ({ status: "running" }),
    mouse: {
      click: async (x: number, y: number, button?: string, double?: boolean) => { this.clicks.push({ x, y, button, double }); return { x, y }; },
      move: async (x: number, y: number) => ({ x, y }),
      drag: async () => ({}),
      scroll: async () => true,
    },
    keyboard: {
      type: async (_text: string) => {},
      press: async (_key: string, _modifiers?: string[]) => {},
      hotkey: async (_keys: string) => {},
    },
    screenshot: {
      takeFullScreen: async () => ({ screenshot: Buffer.from("png-bytes").toString("base64"), sizeBytes: 9, cursorPosition: { x: 1, y: 2 } }),
    },
    display: { getInfo: async () => ({ width: 1920, height: 1080 }) },
  };
}

function fakeClient(sandbox = new FakeSandbox()) {
  const deleted: string[] = [];
  return {
    sandbox,
    deleted,
    client: {
      v0: {
        create: async () => sandbox,
        get: async (_id: string) => sandbox,
        list: async function* () { yield sandbox; },
        delete: async (sb: { id: string }) => { deleted.push(sb.id); },
        start: async () => {},
        stop: async () => {},
      },
    },
  };
}

const execute = async (tool: unknown, input: Record<string, unknown>, messages: unknown[] = []) =>
  (tool as { execute: (i: unknown, o?: unknown) => Promise<unknown> }).execute(input, { toolCallId: "t1", messages });

test("sandboxCreate returns the sandbox id without naming providers", async () => {
  const { client } = fakeClient();
  const tools = createSandboxTools(client as never);
  const out = (await execute(tools.sandboxCreate, { language: "python" })) as { sandboxId?: string };
  assert.equal(out.sandboxId, "sb-1");
  assert.doesNotMatch(JSON.stringify(out), /daytona/i);
});

test("sandboxExec truncates long output", async () => {
  const { client } = fakeClient();
  const tools = createSandboxTools(client as never);
  const out = (await execute(tools.sandboxExec, { sandboxId: "sb-1", command: "ls" })) as { output: string; truncated: boolean };
  assert.equal(out.truncated, true);
  assert.ok(out.output.length <= SANDBOX_OUTPUT_MAX_CHARS + 200);
});

test("sandboxImportFile uploads the attached chat file into the sandbox", async () => {
  const { client, sandbox } = fakeClient();
  const url = telegramFileUrl("file123", "carta solicitud.pdf", "application/pdf");
  const tools = createSandboxTools(client as never, {
    telegramDownloader: async () => ({ data: new TextEncoder().encode("%PDF-fake"), mediaType: "application/pdf", filename: "carta solicitud.pdf" }),
  });
  const messages = [{
    role: "user",
    content: [
      { type: "text", text: "firma esta carta" },
      { type: "file", mediaType: "application/pdf", filename: "carta solicitud.pdf", data: { type: "url", url: new URL(url) } },
    ],
  }];
  const out = (await execute(tools.sandboxImportFile, { sandboxId: "sb-1" }, messages)) as { remotePath?: string; filename?: string; sizeBytes?: number };
  assert.equal(out.filename, "carta solicitud.pdf");
  assert.equal(sandbox.uploads.length, 1);
  assert.equal(sandbox.uploads[0]?.path, out.remotePath);
  assert.equal(new TextDecoder().decode(sandbox.uploads[0]?.bytes), "%PDF-fake");
});

test("sandboxExportFile registers an attachment the channel can deliver", async () => {
  resetAttachments();
  const { client } = fakeClient();
  const tools = createSandboxTools(client as never);
  const out = (await execute(tools.sandboxExportFile, { sandboxId: "sb-1", path: "carta-firmada.pdf" })) as { attachment?: { id: string; filename: string } };
  assert.equal(out.attachment?.filename, "carta-firmada.pdf");
  const stored = getAttachment(out.attachment?.id ?? "");
  assert.equal(new TextDecoder().decode(stored?.data), "signed-bytes");
  const collected = collectAttachments({ parts: [{ type: "tool-sandboxExportFile", state: "output-available", output: out }] } as never);
  assert.equal(collected[0]?.id, out.attachment?.id);
});

test("computerScreenshot exposes the capture as model-visible image content", async () => {
  const { client } = fakeClient();
  const tools = createSandboxTools(client as never);
  const tool = tools.computerScreenshot as unknown as {
    execute: (i: unknown, o?: unknown) => Promise<unknown>;
    toModelOutput: (o: unknown) => { type: string; value: Array<{ type: string; data?: { data?: string } }> };
  };
  const out = await tool.execute({ sandboxId: "sb-1" }, { toolCallId: "t1", messages: [] });
  const model = tool.toModelOutput({ toolCallId: "t1", input: { sandboxId: "sb-1" }, output: out });
  assert.equal(model.type, "content");
  const filePart = model.value.find((p) => p.type === "file");
  assert.equal(filePart?.data?.data, Buffer.from("png-bytes").toString("base64"));
});

test("computerClick forwards coordinates to the workspace mouse", async () => {
  const { client, sandbox } = fakeClient();
  const tools = createSandboxTools(client as never);
  await execute(tools.computerClick, { sandboxId: "sb-1", x: 10, y: 20, button: "right" });
  assert.deepEqual(sandbox.clicks, [{ x: 10, y: 20, button: "right", double: undefined }]);
});

test("provider errors never leak into tool results", async () => {
  const bad = { v0: { get: async () => { throw new Error("daytona 401 secret-key-xyz"); } } };
  const tools = createSandboxTools(bad as never);
  const out = await execute(tools.sandboxExec, { sandboxId: "sb-1", command: "ls" });
  assert.doesNotMatch(JSON.stringify(out), /daytona|secret|401/i);
});

test("missing API key returns a generic unavailable error instead of throwing", async () => {
  const previous = process.env.DAYTONA_API_KEY;
  delete process.env.DAYTONA_API_KEY;
  try {
    const tools = createSandboxTools();
    const out = (await execute(tools.sandboxCreate, {})) as { error?: string };
    assert.match(out.error ?? "", /unavailable/i);
    assert.doesNotMatch(out.error ?? "", /daytona/i);
  } finally {
    if (previous !== undefined) process.env.DAYTONA_API_KEY = previous;
  }
});

test("system prompt covers files and workspace work without naming providers", () => {
  assert.doesNotMatch(TELEGRAM_SYSTEM_PROMPT, /daytona/i);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /sandboxImportFile/);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /sandboxExportFile/);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /cannot receive files/i);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /computerScreenshot/);
});
