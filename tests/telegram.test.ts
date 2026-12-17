import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseTelegramInbound,
  sendTelegramFile,
  type TelegramUpdate,
} from "../src/trigger/telegram.ts";
import { downloadTelegramFile } from "../src/trigger/telegram-files.ts";

const update = (message: TelegramUpdate["message"]): TelegramUpdate => ({
  update_id: 1,
  message: message as TelegramUpdate["message"],
});

test("text-only message stays a plain text inbound", () => {
  const out = parseTelegramInbound(update({
    message_id: 10, date: 0, text: "hola",
    from: { id: 5, is_bot: false, first_name: "Deus" },
    chat: { id: 99, type: "private" },
  }));
  assert.notEqual(out, "");
  if (out === "") return;
  assert.equal(out.message.parts?.[0]?.type, "text");
});

test("document with caption becomes text + file parts and runs a turn", () => {
  const out = parseTelegramInbound(update({
    message_id: 11, date: 0, caption: "firma esta carta por favor y me la retornas",
    document: { file_id: "doc 1/x", file_unique_id: "u1", file_name: "carta solicitud.pdf", mime_type: "application/pdf" },
    from: { id: 5, is_bot: false, first_name: "Deus" },
    chat: { id: 99, type: "private" },
  }));
  assert.notEqual(out, "");
  if (out === "") return;
  const parts = out.message.parts ?? [];
  assert.equal(parts[0]?.type, "text");
  const file = parts.find((p) => p.type === "file") as { mediaType?: string; filename?: string; url?: string } | undefined;
  assert.equal(file?.mediaType, "application/pdf");
  assert.equal(file?.filename, "carta solicitud.pdf");
  assert.ok(file?.url?.startsWith("https://telegram-files.local/"));
  assert.doesNotMatch(file?.url ?? "", /bot[0-9]|api\.telegram\.org/i);
});

test("photo-only message becomes an image file part (largest size)", () => {
  const out = parseTelegramInbound(update({
    message_id: 12, date: 0,
    photo: [
      { file_id: "small", file_unique_id: "s", width: 90, height: 90 },
      { file_id: "big id", file_unique_id: "b", width: 800, height: 800 },
    ],
    chat: { id: 99, type: "private" },
  }));
  assert.notEqual(out, "");
  if (out === "") return;
  const file = (out.message.parts ?? []).find((p) => p.type === "file") as { mediaType?: string; url?: string } | undefined;
  assert.equal(file?.mediaType, "image/jpeg");
  assert.match(decodeURIComponent(file?.url ?? ""), /big idExport|big%20id|big id/);
});

test("non-text update with no file runs no turn", () => {
  const out = parseTelegramInbound(update({ message_id: 13, date: 0, chat: { id: 99, type: "private" } }));
  assert.equal(out, "");
});

test("downloadTelegramFile resolves an owned URL via getFile and returns bytes, never the token URL", async () => {
  const calls: string[] = [];
  const fakeFetch = async (input: unknown) => {
    const url = String((input as { url?: string })?.url ?? input);
    calls.push(url);
    if (url.includes("/getFile")) {
      return { ok: true, json: async () => ({ ok: true, result: { file_path: "documents/file_1.pdf" } }) } as Response;
    }
    return { ok: true, arrayBuffer: async () => new TextEncoder().encode("%PDF-fake").buffer } as Response;
  };
  process.env.TELEGRAM_BOT_TOKEN = "123:TESTTOKEN";
  const owned = "https://telegram-files.local/abc123?name=carta%20solicitud.pdf&type=application%2Fpdf";
  const file = await downloadTelegramFile(new URL(owned), fakeFetch as never);
  assert.equal(new TextDecoder().decode(file?.data), "%PDF-fake");
  assert.equal(file?.mediaType, "application/pdf");
  assert.ok(calls.some((c) => c.includes("/getFile")));
});

test("downloadTelegramFile returns null for URLs it does not own", async () => {
  let called = false;
  const fakeFetch = async () => { called = true; throw new Error("should not fetch"); };
  const file = await downloadTelegramFile(new URL("https://example.com/x.pdf"), fakeFetch as never);
  assert.equal(file, null);
  assert.equal(called, false);
});

test("sendTelegramFile posts a document as multipart form data", async () => {
  let seenUrl = "";
  let seenBody: FormData | undefined;
  const fakeFetch = async (input: unknown, init?: { body?: FormData }) => {
    seenUrl = String((input as { url?: string })?.url ?? input);
    seenBody = init?.body;
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 42 } }) } as Response;
  };
  process.env.TELEGRAM_BOT_TOKEN = "123:TESTTOKEN";
  const id = await sendTelegramFile(99, { data: new TextEncoder().encode("%PDF"), filename: "carta-firmada.pdf", mediaType: "application/pdf" }, undefined, fakeFetch as never);
  assert.equal(id, 42);
  assert.match(seenUrl, /\/sendDocument$/);
  assert.equal(seenBody?.get("chat_id"), "99");
  const sent = seenBody?.get("document") as Blob | undefined;
  assert.equal(sent?.type, "application/pdf");
});

test("sendTelegramFile posts images with sendPhoto", async () => {
  let seenUrl = "";
  const fakeFetch = async (input: unknown) => {
    seenUrl = String((input as { url?: string })?.url ?? input);
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 7 } }) } as Response;
  };
  process.env.TELEGRAM_BOT_TOKEN = "123:TESTTOKEN";
  await sendTelegramFile(99, { data: new TextEncoder().encode("img"), filename: "shot.png", mediaType: "image/png" }, undefined, fakeFetch as never);
  assert.match(seenUrl, /\/sendPhoto$/);
});
