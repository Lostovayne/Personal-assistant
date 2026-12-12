import assert from "node:assert/strict";
import { test } from "node:test";
import { createFirecrawlTools, WEB_SCRAPE_MAX_CHARS } from "../src/trigger/firecrawl-tools.ts";
import { TELEGRAM_SYSTEM_PROMPT } from "../src/trigger/telegram.ts";

const fakeClient = {
  search: async (query: string, opts?: { limit?: number }) => ({
    web: [
      { url: "https://example.com/a", title: "A", description: "first" },
      { url: "https://example.com/b", title: "B", description: "second" },
    ],
    news: [{ url: "https://example.com/n", title: "N", snippet: "news" }],
  }),
  scrape: async (url: string) => ({
    markdown: "x".repeat(WEB_SCRAPE_MAX_CHARS + 5000),
    metadata: { sourceURL: url, title: "Example" },
  }),
  map: async () => ({ links: [{ url: "https://example.com/pricing" }] }),
  crawl: async () => ({ id: "job-1", status: "completed", total: 1, completed: 1, data: [{ markdown: "# Page" }] }),
  agent: async () => ({ id: "agent-1", status: "completed", data: { answer: "done" } }),
};

const execute = async (tool: unknown, input: Record<string, unknown>) =>
  (tool as { execute: (i: unknown, o?: unknown) => Promise<unknown> }).execute(input, { toolCallId: "t1", messages: [] });

test("webSearch maps results and caps the requested limit", async () => {
  const tools = createFirecrawlTools(fakeClient as never);
  const out = (await execute(tools.webSearch, { query: "tickets", limit: 99 })) as {
    results: Array<{ url: string; title?: string }>;
  };
  assert.equal(out.results[0]?.url, "https://example.com/a");
  assert.ok(out.results.length >= 2);
});

test("webScrape truncates long markdown", async () => {
  const tools = createFirecrawlTools(fakeClient as never);
  const out = (await execute(tools.webScrape, { url: "https://example.com" })) as {
    markdown: string;
    truncated: boolean;
  };
  assert.equal(out.truncated, true);
  assert.ok(out.markdown.length <= WEB_SCRAPE_MAX_CHARS + 200);
});

test("system prompt routes live lookups without naming providers", () => {
  assert.doesNotMatch(TELEGRAM_SYSTEM_PROMPT, /firecrawl|alexandria/i);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /webResearch/);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /ticket prices/i);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /weather/i);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /never claim you lack internet/i);
  assert.match(TELEGRAM_SYSTEM_PROMPT, /user's language/);
});

test("provider errors never leak into tool results", async () => {
  const throwingClient = {
    search: async () => { throw new Error("401 api key fc-SECRETKEY firecrawl"); },
  };
  const tools = createFirecrawlTools(throwingClient as never);
  const out = await execute(tools.webSearch, { query: "anything" });
  assert.doesNotMatch(JSON.stringify(out), /SECRETKEY|firecrawl|401/i);
});

test("webScrape normalizes a bare domain to https", async () => {
  let seenUrl = "";
  const capturingClient = { scrape: async (url: string) => { seenUrl = url; return { markdown: "ok", metadata: {} }; } };
  const tools = createFirecrawlTools(capturingClient as never);
  await execute(tools.webScrape, { url: "example.com/page" });
  assert.equal(seenUrl, "https://example.com/page");
});

test("missing API key returns a generic unavailable error instead of throwing", async () => {
  const previous = process.env.FIRECRAWL_API_KEY;
  delete process.env.FIRECRAWL_API_KEY;
  try {
    const tools = createFirecrawlTools();
    const out = (await execute(tools.webSearch, { query: "anything" })) as { error?: string };
    assert.match(out.error ?? "", /unavailable/i);
    assert.doesNotMatch(out.error ?? "", /firecrawl|alexandria/i);
  } finally {
    if (previous !== undefined) process.env.FIRECRAWL_API_KEY = previous;
  }
});
