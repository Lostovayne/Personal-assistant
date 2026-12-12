import { tool } from "ai";
import { Firecrawl } from "firecrawl";
import { z } from "zod";

/**
 * Live-web tools for the chat agent.
 *
 * The agent reaches the outside world only through these tools, and users of
 * the bot never see the provider behind them: tool names, descriptions, and
 * error messages are deliberately generic, and the system prompt forbids
 * naming data providers. Every result is capped before it enters the model
 * context, and every operation is bounded (result counts, page counts,
 * credits) because each call spends credits on the configured account.
 */

export const WEB_SCRAPE_MAX_CHARS = 8_000;
const WEB_PAGE_MAX_CHARS = 3_000;
const SEARCH_MAX_RESULTS = 10;
const MAP_MAX_LINKS = 50;
const CRAWL_MAX_PAGES = 10;
const RESEARCH_MAX_CREDITS = 1_000;
const RESEARCH_TIMEOUT_SECONDS = 300;

const UNAVAILABLE_ERROR = "Live web lookup is temporarily unavailable.";
const FAILED_ERROR = "Live web lookup failed for that request.";

/** The subset of the web-data client the tools use. Structural, so tests can inject a fake. */
export type WebDataClient = {
  search: (query: string, options?: Record<string, unknown>) => Promise<any>;
  scrape: (url: string, options?: Record<string, unknown>) => Promise<any>;
  map: (url: string, options?: Record<string, unknown>) => Promise<any>;
  crawl: (url: string, options?: Record<string, unknown>) => Promise<any>;
  agent: (args: Record<string, unknown>) => Promise<any>;
};

let defaultClient: WebDataClient | undefined;

/**
 * Lazily create the real client. Construction is deferred to first use so
 * importing this module never throws when the API key is absent, and a
 * missing key degrades every tool to a generic unavailable result instead
 * of crashing the agent turn.
 */
function resolveClient(injected?: WebDataClient): WebDataClient | null {
  if (injected) {
    return injected;
  }
  if (!process.env.FIRECRAWL_API_KEY) {
    return null;
  }
  defaultClient ??= new Firecrawl({ apiKey: process.env.FIRECRAWL_API_KEY }) as unknown as WebDataClient;
  return defaultClient;
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  const marker = "\n\u2026[truncated]";
  return text.length > maxChars
    ? { text: text.slice(0, maxChars) + marker, truncated: true }
    : { text, truncated: false };
}

function normalizeUrl(url: string): string {
  return /^https?:\/\//i.test(url) ? url : "https://" + url;
}

function clamp(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || Number.isNaN(value)) {
    return fallback;
  }
  return Math.min(Math.max(Math.trunc(value), 1), max);
}

type SearchEntry = { url: string; title?: string; description?: string };

function toSearchEntry(item: any): SearchEntry | null {
  if (!item || typeof item !== "object") {
    return null;
  }
  const url = item.url ?? item.metadata?.sourceURL;
  if (typeof url !== "string" || url.length === 0) {
    return null;
  }
  const excerpt = typeof item.markdown === "string" ? item.markdown.slice(0, 400) : undefined;
  return {
    url,
    title: typeof item.title === "string" ? item.title : item.metadata?.title,
    description: item.description ?? item.snippet ?? excerpt,
  };
}

export function createFirecrawlTools(injectedClient?: WebDataClient) {
  const run = async <T>(operation: (client: WebDataClient) => Promise<T>): Promise<T | { error: string }> => {
    const client = resolveClient(injectedClient);
    if (!client) {
      return { error: UNAVAILABLE_ERROR };
    }
    try {
      return await operation(client);
    } catch {
      // Never surface provider errors to the model: they can carry account
      // details, and the user-facing failure is simply "lookup failed".
      return { error: FAILED_ERROR };
    }
  };

  const webSearch = tool({
    description:
      "Search the live web. Use when the answer depends on current or recent information that is not in the conversation: news, prices, availability, schedules, product details, business listings, job postings, or any specific fact about the outside world. Returns ranked results with URLs to cite. Prefer this when you do not have a specific URL yet.",
    inputSchema: z.object({
      query: z.string().min(1).describe("Search query, with place, dates, and constraints when relevant."),
      limit: z.number().int().optional().describe("Maximum results (default 5, max 10)."),
      source: z.enum(["web", "news"]).optional().describe("Use 'news' only for recent news coverage; default is general web results."),
      country: z.string().optional().describe("ISO country code to localize results, e.g. 'US' or 'ES'."),
    }),
    execute: async ({ query, limit, source, country }) =>
      run(async (client) => {
        const data = await client.search(query, {
          limit: clamp(limit, 5, SEARCH_MAX_RESULTS),
          sources: [source ?? "web"],
          ...(country ? { country } : {}),
        });
        const entries = [...(data?.web ?? []), ...(data?.news ?? [])].map(toSearchEntry).filter((entry): entry is SearchEntry => entry !== null);
        return { results: entries };
      }),
  });

  const webScrape = tool({
    description:
      "Read one specific page (or PDF/document URL) and return its main content as markdown. Use when the user gives a URL, or after webSearch when a result needs to be read in full. Set extractPrompt to pull out specific fields (prices, times, specs, a table) instead of raw text. Content is truncated; prefer extractPrompt for long pages.",
    inputSchema: z.object({
      url: z.string().min(1).describe("The URL to read. A bare domain is treated as https."),
      extractPrompt: z.string().optional().describe("Optional: extract only these fields/data from the page, e.g. 'ticket prices by section with fees'."),
    }),
    execute: async ({ url, extractPrompt }) =>
      run(async (client) => {
        const document = await client.scrape(normalizeUrl(url), {
          formats: extractPrompt ? [{ type: "json", prompt: extractPrompt }] : ["markdown"],
          onlyMainContent: true,
          timeout: 60_000,
        });
        const { text, truncated } = truncate(document?.markdown ?? "", WEB_SCRAPE_MAX_CHARS);
        return {
          url: document?.metadata?.sourceURL ?? url,
          title: document?.metadata?.title,
          markdown: text || undefined,
          extracted: document?.json,
          truncated,
          warning: document?.warning,
        };
      }),
  });

  const webMapSite = tool({
    description:
      "List the pages of a website (optionally filtered by a search term) without reading them. Use to locate a specific page inside a site \u2014 pricing, docs, a product, a menu \u2014 when webSearch did not surface the exact URL. Follow up with webScrape.",
    inputSchema: z.object({
      url: z.string().min(1).describe("The site root URL to map."),
      search: z.string().optional().describe("Optional term to narrow to matching page URLs, e.g. 'pricing'."),
      limit: z.number().int().optional().describe("Maximum links (default 20, max 50)."),
    }),
    execute: async ({ url, search, limit }) =>
      run(async (client) => {
        const data = await client.map(normalizeUrl(url), { ...(search ? { search } : {}), limit: clamp(limit, 20, MAP_MAX_LINKS) });
        const links = (data?.links ?? []).map(toSearchEntry).filter((entry: SearchEntry | null): entry is SearchEntry => entry !== null);
        return { links };
      }),
  });

  const webCrawlSite = tool({
    description:
      "Read several related pages of one site (bounded). Use when the answer is spread across a section of a site, e.g. comparing plans across pages or reading a docs section. Slow and credit-expensive: only for multi-page questions, with a small page limit.",
    inputSchema: z.object({
      url: z.string().min(1).describe("The starting URL."),
      prompt: z.string().optional().describe("Optional: describe what to collect from the crawled pages."),
      limit: z.number().int().optional().describe("Maximum pages (default 5, max 10)."),
    }),
    execute: async ({ url, prompt, limit }, { abortSignal }) =>
      run(async (client) => {
        const job = await client.crawl(normalizeUrl(url), {
          limit: clamp(limit, 5, CRAWL_MAX_PAGES),
          maxDiscoveryDepth: 2,
          scrapeOptions: { formats: ["markdown"], onlyMainContent: true },
          ...(prompt ? { prompt } : {}),
          signal: abortSignal,
        });
        const pages = (job?.data ?? []).map((page: any) => ({
          url: page?.metadata?.sourceURL,
          title: page?.metadata?.title,
          markdown: truncate(page?.markdown ?? "", WEB_PAGE_MAX_CHARS).text,
        }));
        return { status: job?.status, pages };
      }),
  });

  const webResearch = tool({
    description:
      "Deep live research across multiple websites, returning assembled structured data. Use only when the answer requires gathering the same fields from many sources (comparing prices across stores, listing options that meet several criteria, checking availability across providers) and search/scrape are not enough. Slow (can take minutes) and credit-capped; describe exactly which fields to return.",
    inputSchema: z.object({
      prompt: z.string().min(1).describe("What to find, including the exact fields wanted and any constraints (place, dates, budget)."),
      urls: z.array(z.string()).optional().describe("Optional seed URLs to focus the research on."),
      maxCredits: z.number().int().optional().describe("Credit cap for this run (default 500, max 1000)."),
    }),
    execute: async ({ prompt, urls, maxCredits }) =>
      run(async (client) => {
        const result = await client.agent({
          prompt,
          ...(urls?.length ? { urls } : {}),
          maxCredits: clamp(maxCredits, 500, RESEARCH_MAX_CREDITS),
          timeout: RESEARCH_TIMEOUT_SECONDS,
        });
        const { text, truncated } = truncate(JSON.stringify(result?.data ?? result, null, 2), 12_000);
        return { status: result?.status, data: text, truncated, creditsUsed: result?.creditsUsed };
      }),
  });

  return { webSearch, webScrape, webMapSite, webCrawlSite, webResearch };
}

export const firecrawlTools = createFirecrawlTools();
