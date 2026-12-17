import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collectAttachments,
  getAttachment,
  registerAttachment,
  resetAttachments,
} from "../src/trigger/attachments.ts";

test("registerAttachment stores bytes retrievable by id", () => {
  resetAttachments();
  const att = registerAttachment(new TextEncoder().encode("signed bytes"), "carta-firmada.pdf", "application/pdf");
  const stored = getAttachment(att.id);
  assert.equal(stored?.filename, "carta-firmada.pdf");
  assert.equal(stored?.mediaType, "application/pdf");
  assert.equal(new TextDecoder().decode(stored?.data), "signed bytes");
});

test("collectAttachments reads tool outputs and ignores incomplete parts", () => {
  resetAttachments();
  const a = registerAttachment(new TextEncoder().encode("a"), "a.pdf", "application/pdf");
  const b = registerAttachment(new TextEncoder().encode("b"), "b.png", "image/png");
  const message = {
    parts: [
      { type: "text", text: "done" },
      { type: "tool-sandboxExportFile", state: "output-available", output: { path: "out", attachment: a } },
      { type: "dynamic-tool", toolName: "other", state: "output-available", output: { attachments: [b, a] } },
      { type: "tool-broken", state: "output-error", output: { attachment: b } },
      { type: "tool-streaming", state: "input-streaming", input: {} },
    ],
  };
  const found = collectAttachments(message as never);
  assert.deepEqual(found.map((f) => f.id), [a.id, b.id]);
});

test("collectAttachments returns empty for plain text replies", () => {
  const found = collectAttachments({ parts: [{ type: "text", text: "hi" }] } as never);
  assert.deepEqual(found, []);
});
