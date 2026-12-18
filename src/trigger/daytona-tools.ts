import { tool } from "ai";
import { Daytona } from "@daytona/sdk";
import { z } from "zod";
import { registerAttachment } from "./attachments.js";
import {
  bytesFromDataUrl,
  downloadTelegramFile,
  parseTelegramFileUrl,
  type TelegramFileDownload,
} from "./telegram-files.js";

/**
 * Workspace and desktop tools for the chat agent.
 *
 * The agent works on files and GUI tasks inside a disposable cloud computer
 * (a sandbox): create one, import the file the user attached, run commands or
 * drive the desktop (mouse, keyboard, screenshots), then export the finished
 * file back to the chat. Users never see the provider behind these tools:
 * names, descriptions, and errors are generic, every result is capped before
 * it enters the model context, and provider errors (which can carry account
 * details) are masked behind a generic failure message.
 *
 * The client is structural so tests can inject a fake; the real client is
 * constructed lazily from the v0 API, so importing this module never throws
 * when the API key is absent.
 */

export const SANDBOX_OUTPUT_MAX_CHARS = 8_000;
const LIST_MAX_ENTRIES = 25;
const FILE_LIST_MAX_ENTRIES = 100;
const EXEC_TIMEOUT_MAX_SECONDS = 600;

const UNAVAILABLE_ERROR = "Computer workspace is temporarily unavailable.";
const FAILED_ERROR = "Computer workspace operation failed.";

type ExecResultLike = { exitCode: number; result: string };

/** The subset of a sandbox the tools use. Structural, so tests can inject a fake. */
export type SandboxLike = {
  id: string;
  name?: string;
  state?: unknown;
  fs: {
    listFiles: (path: string, options?: { depth?: number }) => Promise<any[]>;
    downloadFile: (remotePath: string) => Promise<Buffer | Uint8Array>;
    uploadFile: (file: Buffer, remotePath: string, timeout?: number) => Promise<void>;
  };
  process: {
    executeCommand: (command: string, cwd?: string, env?: Record<string, string>, timeout?: number) => Promise<ExecResultLike>;
    codeRun: (code: string, params?: unknown, timeout?: number) => Promise<ExecResultLike>;
  };
  computerUse: {
    start: () => Promise<any>;
    stop: () => Promise<any>;
    getStatus: () => Promise<any>;
    mouse: {
      click: (x: number, y: number, button?: string, double?: boolean) => Promise<any>;
      move: (x: number, y: number) => Promise<any>;
      drag: (startX: number, startY: number, endX: number, endY: number, button?: string) => Promise<any>;
      scroll: (x: number, y: number, direction: "up" | "down" | "left" | "right", amount?: number) => Promise<any>;
    };
    keyboard: {
      type: (text: string, delay?: number) => Promise<void>;
      press: (key: string, modifiers?: string[]) => Promise<void>;
      hotkey: (keys: string) => Promise<void>;
    };
    screenshot: {
      takeFullScreen: (showCursor?: boolean) => Promise<{ screenshot?: string; sizeBytes?: number; cursorPosition?: unknown }>;
    };
    display?: { getInfo: () => Promise<any> };
  };
};

/** The subset of the workspace client the tools use. */
export type SandboxClient = {
  v0: {
    create: (params?: Record<string, unknown>) => Promise<SandboxLike>;
    get: (sandboxIdOrName: string) => Promise<SandboxLike>;
    list: (query?: unknown) => AsyncIterable<SandboxLike> | Promise<AsyncIterable<SandboxLike>>;
    delete: (sandbox: SandboxLike, timeout?: number, wait?: boolean) => Promise<void>;
    start?: (sandbox: SandboxLike, timeout?: number) => Promise<void>;
    stop?: (sandbox: SandboxLike) => Promise<void>;
  };
};

export type SandboxToolsOptions = {
  /** Resolves chat-attached file URLs to bytes. Defaults to the Telegram downloader. */
  telegramDownloader?: (url: URL) => Promise<TelegramFileDownload | null>;
  /**
   * Clerk user id that owns every sandbox these tools touch. When set,
   * created sandboxes are named under this owner's prefix and tools refuse
   * sandboxes outside it, so one user's workspace is never reachable from
   * another user's turn.
   */
  ownerScope?: string;
};

function sanitizeSandboxNamePart(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
}

/** Name prefix every sandbox owned by this user carries, e.g. "pa-user_abc-". */
export function sandboxOwnerPrefix(ownerScope: string): string {
  return "pa-" + sanitizeSandboxNamePart(ownerScope) + "-";
}

/** The owned name for a sandbox: the owner prefix plus the requested (or default) name. */
export function scopedSandboxName(ownerScope: string, requestedName?: string): string {
  const requested = requestedName ? sanitizeSandboxNamePart(requestedName) : "";
  return sandboxOwnerPrefix(ownerScope) + (requested || "workspace");
}

const NOT_OWNER_ERROR = "Workspace not found.";

let defaultClient: SandboxClient | undefined;

function resolveClient(injected?: SandboxClient): SandboxClient | null {
  if (injected) return injected;
  if (!process.env.DAYTONA_API_KEY) return null;
  defaultClient ??= new Daytona({ apiKey: process.env.DAYTONA_API_KEY }) as unknown as SandboxClient;
  return defaultClient;
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  const marker = "\n\u2026[truncated]";
  return text.length > maxChars
    ? { text: text.slice(0, maxChars) + marker, truncated: true }
    : { text, truncated: false };
}

function clamp(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 1), max);
}

function stateLabel(state: unknown): string | undefined {
  if (typeof state === "string") return state;
  if (state && typeof state === "object") {
    const inner = (state as Record<string, unknown>).state;
    if (typeof inner === "string") return inner;
  }
  return undefined;
}

function sandboxSummary(sandbox: SandboxLike) {
  return { sandboxId: sandbox.id, name: sandbox.name, state: stateLabel(sandbox.state) };
}

function errorMessageOf(result: any): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const message = result.message ?? result.status;
  return typeof message === "string" ? truncate(message, 500).text : undefined;
}

type AttachedFileRef = { url: string; filename?: string; mediaType?: string };

/** Find file parts in the conversation messages handed to a tool call, newest first. */
function findAttachedFiles(messages: unknown): AttachedFileRef[] {
  const found: AttachedFileRef[] = [];
  if (!Array.isArray(messages)) return found;
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = (messages[i] as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const part = content[j] as Record<string, any>;
      if (!part || part.type !== "file") continue;
      let url: string | undefined;
      const data = part.data;
      if (data && typeof data === "object") {
        if (data.type === "url" && data.url) url = String(data.url);
        else if (data.type === "data" && typeof data.data === "string") url = "data:" + (part.mediaType ?? "application/octet-stream") + ";base64," + data.data;
      } else if (typeof data === "string") {
        url = data;
      }
      if (typeof part.url === "string") url = part.url;
      if (url) {
        found.push({
          url,
          filename: typeof part.filename === "string" ? part.filename : undefined,
          mediaType: typeof part.mediaType === "string" ? part.mediaType : undefined,
        });
      }
    }
  }
  return found;
}

export function createSandboxTools(injectedClient?: SandboxClient, options: SandboxToolsOptions = {}) {
  const downloadAttached = options.telegramDownloader ?? downloadTelegramFile;
  const ownerPrefix = options.ownerScope ? sandboxOwnerPrefix(options.ownerScope) : null;
  const ownedByScope = (sandbox: SandboxLike) =>
    !ownerPrefix || (typeof sandbox.name === "string" && sandbox.name.startsWith(ownerPrefix));
  // Screenshot base64 by returned-output identity: the model sees the image in
  // this turn (same object), but the huge base64 never lands in the transcript.
  const screenshotData = new WeakMap<object, string>();

  const run = async <T>(operation: (client: SandboxClient) => Promise<T>): Promise<T | { error: string }> => {
    const client = resolveClient(injectedClient);
    if (!client) return { error: UNAVAILABLE_ERROR };
    try {
      return await operation(client);
    } catch {
      // Never surface provider errors: they can carry account details.
      return { error: FAILED_ERROR };
    }
  };

  const withSandbox = <T>(
    sandboxId: string,
    operation: (client: SandboxClient, sandbox: SandboxLike) => Promise<T>,
  ) =>
    run(async (client) => {
      const sandbox = await client.v0.get(sandboxId);
      if (!ownedByScope(sandbox)) return { error: NOT_OWNER_ERROR } as T;
      return operation(client, sandbox);
    });

  const execResult = (result: ExecResultLike) => {
    const { text, truncated } = truncate(result?.result ?? "", SANDBOX_OUTPUT_MAX_CHARS);
    return { exitCode: result?.exitCode, output: text, truncated };
  };

  const sandboxIdField = z.string().min(1).describe("Id of the workspace, returned by sandboxCreate.");

  const sandboxCreate = tool({
    description:
      "Create a disposable computer workspace for running commands, code, and GUI tasks, and for working on files. Create one when the user asks to sign, edit, convert, generate, or process a file, run code, or use a desktop app. Returns a sandboxId to reuse for every later workspace step in this task.",
    inputSchema: z.object({
      language: z.enum(["typescript", "javascript", "python", "bash"]).optional().describe("Primary runtime for the workspace (default: typescript)."),
      name: z.string().optional().describe("Optional workspace name."),
    }),
    execute: async ({ language, name }) =>
      run(async (client) => {
        const finalName = options.ownerScope ? scopedSandboxName(options.ownerScope, name) : name;
        const sandbox = await client.v0.create({ language: language ?? "typescript", ...(finalName ? { name: finalName } : {}) });
        return sandboxSummary(sandbox);
      }),
  });

  const sandboxList = tool({
    description: "List existing workspaces (id, name, state). Use to reuse a workspace from an earlier task instead of creating a new one.",
    inputSchema: z.object({
      limit: z.number().int().optional().describe("Maximum workspaces to return (default 10, max 25)."),
    }),
    execute: async ({ limit }) =>
      run(async (client) => {
        const max = clamp(limit, 10, LIST_MAX_ENTRIES);
        const iterable = await client.v0.list();
        const sandboxes: ReturnType<typeof sandboxSummary>[] = [];
        for await (const sandbox of iterable) {
          if (!ownedByScope(sandbox)) continue;
          sandboxes.push(sandboxSummary(sandbox));
          if (sandboxes.length >= max) break;
        }
        return { sandboxes };
      }),
  });

  const sandboxDelete = tool({
    description: "Delete a disposable workspace and everything in it. Call when the task is finished and the workspace is no longer needed.",
    inputSchema: z.object({ sandboxId: sandboxIdField }),
    execute: async ({ sandboxId }) =>
      withSandbox(sandboxId, async (client, sandbox) => {
        await client.v0.delete(sandbox, 60, true);
        return { sandboxId, deleted: true };
      }),
  });

  const sandboxStart = tool({
    description: "Start a stopped workspace so its commands, files, and desktop are usable again.",
    inputSchema: z.object({ sandboxId: sandboxIdField }),
    execute: async ({ sandboxId }) =>
      withSandbox(sandboxId, async (client, sandbox) => {
        if (client.v0.start) await client.v0.start(sandbox);
        else await (sandbox as unknown as { start?: () => Promise<void> }).start?.();
        return { sandboxId, started: true };
      }),
  });

  const sandboxStop = tool({
    description: "Stop a workspace without deleting it, so it (and its files) can be resumed later.",
    inputSchema: z.object({ sandboxId: sandboxIdField }),
    execute: async ({ sandboxId }) =>
      withSandbox(sandboxId, async (client, sandbox) => {
        if (client.v0.stop) await client.v0.stop(sandbox);
        else await (sandbox as unknown as { stop?: () => Promise<void> }).stop?.();
        return { sandboxId, stopped: true };
      }),
  });

  const sandboxExec = tool({
    description:
      "Run a shell command in the workspace and return its output (truncated). Use for installing tools, inspecting files, converting or signing documents, and any work the file tools cannot do. Check the exit code and output before reporting success.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      command: z.string().min(1).describe("Shell command to run."),
      cwd: z.string().optional().describe("Optional working directory inside the workspace."),
      timeoutSeconds: z.number().int().optional().describe("Timeout in seconds (default 120, max 600)."),
    }),
    execute: async ({ sandboxId, command, cwd, timeoutSeconds }) =>
      withSandbox(sandboxId, async (_client, sandbox) =>
        execResult(await sandbox.process.executeCommand(command, cwd, undefined, clamp(timeoutSeconds, 120, EXEC_TIMEOUT_MAX_SECONDS))),
      ),
  });

  const sandboxCodeRun = tool({
    description: "Run a code snippet in the workspace and return its output (truncated). Good for scripts that process files the user sent.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      code: z.string().min(1).describe("Code to execute."),
      timeoutSeconds: z.number().int().optional().describe("Timeout in seconds (default 120, max 600)."),
    }),
    execute: async ({ sandboxId, code, timeoutSeconds }) =>
      withSandbox(sandboxId, async (_client, sandbox) =>
        execResult(await sandbox.process.codeRun(code, undefined, clamp(timeoutSeconds, 120, EXEC_TIMEOUT_MAX_SECONDS))),
      ),
  });

  const sandboxListFiles = tool({
    description: "List files in a workspace directory. Use to see what the user's uploaded file and your results look like on disk.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      path: z.string().optional().describe("Directory to list (default: workspace root)."),
      depth: z.number().int().optional().describe("Recursion depth (default 1, max 3)."),
    }),
    execute: async ({ sandboxId, path, depth }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const entries = await sandbox.fs.listFiles(path ?? ".", { depth: clamp(depth, 1, 3) });
        return {
          files: (entries ?? []).slice(0, FILE_LIST_MAX_ENTRIES).map((entry: any) => ({
            name: entry?.name,
            path: entry?.path,
            sizeBytes: entry?.size,
            isDir: entry?.isDir,
          })),
        };
      }),
  });

  const sandboxReadText = tool({
    description: "Read a text file from the workspace (truncated). Use to verify a result before exporting it.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      path: z.string().min(1).describe("Path of the file inside the workspace."),
    }),
    execute: async ({ sandboxId, path }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const bytes = await sandbox.fs.downloadFile(path);
        const text = new TextDecoder().decode(bytes);
        const { text: clipped, truncated } = truncate(text, SANDBOX_OUTPUT_MAX_CHARS);
        return { path, content: clipped, truncated, sizeBytes: bytes.byteLength };
      }),
  });

  const sandboxWriteText = tool({
    description: "Write (or overwrite) a text file in the workspace. Use to create scripts or small documents before running or exporting them.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      path: z.string().min(1).describe("Destination path inside the workspace."),
      content: z.string().describe("Text content to write."),
    }),
    execute: async ({ sandboxId, path, content }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const bytes = Buffer.from(content, "utf8");
        await sandbox.fs.uploadFile(bytes, path);
        return { path, sizeBytes: bytes.byteLength };
      }),
  });

  const sandboxImportFile = tool({
    description:
      "Import the file the user attached to this conversation into the workspace, so you can work on it (sign, edit, convert, inspect). Finds the newest attached file, or the one matching filename. The file is uploaded under remotePath, or under its own name by default. Import before operating on any attached file; merely reading the chat attachment is not enough to modify it.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      remotePath: z.string().optional().describe("Destination path inside the workspace (default: the attached file's name)."),
      filename: z.string().optional().describe("Which attached file to import, matched by name."),
    }),
    execute: async ({ sandboxId, remotePath, filename }, { messages }) => {
      const attached = findAttachedFiles(messages).filter((f) => !filename || f.filename === filename);
      const target = attached[0];
      if (!target) {
        return { error: "No attached file was found in this conversation to import." };
      }
      return withSandbox(sandboxId, async (_client, sandbox) => {
        let bytes: Uint8Array | undefined;
        let mediaType = target.mediaType;
        if (target.url.startsWith("data:")) {
          const decoded = bytesFromDataUrl(target.url);
          bytes = decoded?.data;
          mediaType = target.mediaType ?? decoded?.mediaType;
        } else {
          const parsed = parseTelegramFileUrl(target.url);
          const downloaded = await downloadAttached(new URL(target.url));
          bytes = downloaded?.data;
          mediaType = target.mediaType ?? downloaded?.mediaType ?? parsed?.mediaType;
        }
        if (!bytes) {
          return { error: "That attached file is not available to import." };
        }
        const name = target.filename ?? "uploaded-file";
        const destination = remotePath && remotePath.trim() ? remotePath : name;
        await sandbox.fs.uploadFile(Buffer.from(bytes), destination);
        return {
          sandboxId,
          remotePath: destination,
          filename: name,
          mediaType: mediaType ?? "application/octet-stream",
          sizeBytes: bytes.byteLength,
        };
      });
    },
  });

  const sandboxExportFile = tool({
    description:
      "Send a finished file from the workspace back to the user in this chat (signed/edited document, generated report, image, spreadsheet...). The file is delivered with your reply. Export only finished results, and only claim a file was sent after this succeeds. Verify the file first (list/read/exit code) so you never send a broken result.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      path: z.string().min(1).describe("Path of the finished file inside the workspace."),
      filename: z.string().optional().describe("Name the user sees (default: the file's base name)."),
      mediaType: z.string().optional().describe("MIME type (default: inferred from the extension, else octet-stream)."),
    }),
    execute: async ({ sandboxId, path, filename, mediaType }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const bytes = await sandbox.fs.downloadFile(path);
        const baseName = path.split("/").filter(Boolean).pop() ?? "file";
        const name = filename && filename.trim() ? filename : baseName;
        const inferred = mediaType ?? guessMediaType(name);
        const attachment = registerAttachment(Uint8Array.from(bytes), name, inferred);
        return {
          path,
          attachment,
          note: "This file will be delivered to the user with your reply.",
        };
      }),
  });

  const computerStart = tool({
    description: "Start the desktop environment in the workspace (virtual display and GUI session) so mouse, keyboard, and screenshot tools work. Start it before any GUI task; either a Linux or Windows workspace works.",
    inputSchema: z.object({ sandboxId: sandboxIdField }),
    execute: async ({ sandboxId }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const started = await sandbox.computerUse.start();
        return { sandboxId, status: errorMessageOf(started), started: true };
      }),
  });

  const computerStop = tool({
    description: "Stop the desktop environment in the workspace. Call when the GUI task is done.",
    inputSchema: z.object({ sandboxId: sandboxIdField }),
    execute: async ({ sandboxId }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const stopped = await sandbox.computerUse.stop();
        return { sandboxId, status: errorMessageOf(stopped), stopped: true };
      }),
  });

  const computerStatus = tool({
    description: "Report the desktop environment status and display size. Check before screenshotting or clicking blind.",
    inputSchema: z.object({ sandboxId: sandboxIdField }),
    execute: async ({ sandboxId }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const status = await sandbox.computerUse.getStatus();
        let display: Record<string, unknown> | undefined;
        try {
          const info = await sandbox.computerUse.display?.getInfo();
          if (info && typeof info === "object") {
            display = {
              width: (info as Record<string, unknown>).width,
              height: (info as Record<string, unknown>).height,
            };
          }
        } catch {
          display = undefined;
        }
        return { sandboxId, status: errorMessageOf(status) ?? status?.status, display };
      }),
  });

  const computerScreenshot = tool({
    description:
      "Take a screenshot of the workspace desktop and look at it. Always screenshot before clicking or typing, and again after an action to verify its effect. Coordinates for mouse tools refer to this image.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      showCursor: z.boolean().optional().describe("Include the mouse cursor in the capture."),
    }),
    execute: async ({ sandboxId, showCursor }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const shot = await sandbox.computerUse.screenshot.takeFullScreen(showCursor ?? false);
        if (!shot?.screenshot) {
          return { error: FAILED_ERROR };
        }
        const output = {
          sizeBytes: shot.sizeBytes,
          cursorPosition: shot.cursorPosition,
          captured: true as const,
        };
        screenshotData.set(output, shot.screenshot);
        return output;
      }),
    toModelOutput: ({ output }) => {
      const base64 = output && typeof output === "object" ? screenshotData.get(output as object) : undefined;
      const size = (output as { sizeBytes?: number })?.sizeBytes;
      const text = "Screenshot captured" + (size ? " (" + size + " bytes)" : "") + ". Coordinates in mouse tools refer to this image.";
      return base64
        ? {
            type: "content" as const,
            value: [
              { type: "text" as const, text },
              { type: "file" as const, mediaType: "image/png", data: { type: "data" as const, data: base64 } },
            ],
          }
        : { type: "text" as const, value: text };
    },
  });

  const computerClick = tool({
    description: "Click at desktop coordinates (from the latest screenshot or display info). Screenshot again afterwards to verify the effect.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      x: z.number().int().describe("Horizontal pixel coordinate."),
      y: z.number().int().describe("Vertical pixel coordinate."),
      button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button (default left)."),
      doubleClick: z.boolean().optional().describe("Double-click instead of a single click."),
    }),
    execute: async ({ sandboxId, x, y, button, doubleClick }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const result = await sandbox.computerUse.mouse.click(x, y, button, doubleClick);
        return { clicked: true, x: result?.x ?? x, y: result?.y ?? y };
      }),
  });

  const computerMove = tool({
    description: "Move the desktop mouse cursor to coordinates without clicking.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      x: z.number().int(),
      y: z.number().int(),
    }),
    execute: async ({ sandboxId, x, y }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        const result = await sandbox.computerUse.mouse.move(x, y);
        return { moved: true, x: result?.x ?? x, y: result?.y ?? y };
      }),
  });

  const computerDrag = tool({
    description: "Drag the mouse from one point to another on the desktop.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      fromX: z.number().int(),
      fromY: z.number().int(),
      toX: z.number().int(),
      toY: z.number().int(),
      button: z.enum(["left", "right", "middle"]).optional(),
    }),
    execute: async ({ sandboxId, fromX, fromY, toX, toY, button }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        await sandbox.computerUse.mouse.drag(fromX, fromY, toX, toY, button);
        return { dragged: true, fromX, fromY, toX, toY };
      }),
  });

  const computerScroll = tool({
    description: "Scroll at a desktop position.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      x: z.number().int(),
      y: z.number().int(),
      direction: z.enum(["up", "down", "left", "right"]),
      amount: z.number().int().optional().describe("Scroll amount (provider default if omitted)."),
    }),
    execute: async ({ sandboxId, x, y, direction, amount }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        await sandbox.computerUse.mouse.scroll(x, y, direction, amount);
        return { scrolled: true, direction };
      }),
  });

  const computerType = tool({
    description: "Type text into the focused desktop application, as if on a keyboard.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      text: z.string().min(1).describe("Text to type."),
    }),
    execute: async ({ sandboxId, text }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        await sandbox.computerUse.keyboard.type(text);
        return { typed: true, characters: text.length };
      }),
  });

  const computerPressKey = tool({
    description: "Press a single key (e.g. Enter, Tab, Escape, F5) on the desktop, optionally with modifiers.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      key: z.string().min(1),
      modifiers: z.array(z.string()).optional().describe("Key modifiers held while pressing, e.g. ['ctrl']."),
    }),
    execute: async ({ sandboxId, key, modifiers }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        await sandbox.computerUse.keyboard.press(key, modifiers);
        return { pressed: true, key };
      }),
  });

  const computerHotkey = tool({
    description: "Press a key combination on the desktop, e.g. 'ctrl+s' to save or 'alt+tab' to switch windows.",
    inputSchema: z.object({
      sandboxId: sandboxIdField,
      keys: z.string().min(1).describe("Combination such as 'ctrl+s'."),
    }),
    execute: async ({ sandboxId, keys }) =>
      withSandbox(sandboxId, async (_client, sandbox) => {
        await sandbox.computerUse.keyboard.hotkey(keys);
        return { pressed: true, keys };
      }),
  });

  return {
    sandboxCreate,
    sandboxList,
    sandboxDelete,
    sandboxStart,
    sandboxStop,
    sandboxExec,
    sandboxCodeRun,
    sandboxListFiles,
    sandboxReadText,
    sandboxWriteText,
    sandboxImportFile,
    sandboxExportFile,
    computerStart,
    computerStop,
    computerStatus,
    computerScreenshot,
    computerClick,
    computerMove,
    computerDrag,
    computerScroll,
    computerType,
    computerPressKey,
    computerHotkey,
  };
}

function guessMediaType(filename: string): string {
  const ext = filename.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "pdf": return "application/pdf";
    case "png": return "image/png";
    case "jpg":
    case "jpeg": return "image/jpeg";
    case "gif": return "image/gif";
    case "webp": return "image/webp";
    case "txt": return "text/plain";
    case "md": return "text/markdown";
    case "json": return "application/json";
    case "csv": return "text/csv";
    case "html": return "text/html";
    case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "zip": return "application/zip";
    default: return "application/octet-stream";
  }
}

/** Alias matching the provider-named factory style of the other tool modules. */
export const createDaytonaTools = createSandboxTools;

export const sandboxTools = createSandboxTools();
export const daytonaTools = sandboxTools;