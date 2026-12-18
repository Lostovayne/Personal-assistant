import { and, eq } from "drizzle-orm";
import { channelIdentifiers } from "./schema.js";
import type { db } from "./db.js";

/**
 * The link between an external chat account (a Telegram user id, today) and
 * the Clerk user it belongs to, stored in the channel_identifiers table. This
 * is the one place that reads and writes that mapping, so the Hono gate
 * (read) and the Clerk link task (write) can never disagree on its shape.
 */
export type ChannelIdentifierStore = {
  findClerkUserId(platform: string, externalUserId: string): Promise<string | null>;
  upsertLink(platform: string, externalUserId: string, clerkUserId: string): Promise<void>;
};

type DbClient = typeof db;

export function createDrizzleChannelStore(database: DbClient): ChannelIdentifierStore {
  return {
    async findClerkUserId(platform, externalUserId) {
      const rows = await database
        .select({ clerkUserId: channelIdentifiers.clerkUserId })
        .from(channelIdentifiers)
        .where(
          and(
            eq(channelIdentifiers.platform, platform),
            eq(channelIdentifiers.externalUserId, externalUserId),
          ),
        )
        .limit(1);
      return rows[0]?.clerkUserId ?? null;
    },
    async upsertLink(platform, externalUserId, clerkUserId) {
      await database
        .insert(channelIdentifiers)
        .values({ platform, externalUserId, clerkUserId })
        .onConflictDoUpdate({
          target: [channelIdentifiers.platform, channelIdentifiers.externalUserId],
          set: { clerkUserId, linkedAt: new Date() },
        });
    },
  };
}

/** In-memory store for tests and local checks; never used in production paths. */
export function createMemoryChannelStore(
  seed?: Iterable<{ platform: string; externalUserId: string; clerkUserId: string }>,
): ChannelIdentifierStore {
  const rows = new Map<string, string>();
  const key = (platform: string, externalUserId: string) => platform + ":" + externalUserId;
  for (const row of seed ?? []) {
    rows.set(key(row.platform, row.externalUserId), row.clerkUserId);
  }
  return {
    async findClerkUserId(platform, externalUserId) {
      return rows.get(key(platform, externalUserId)) ?? null;
    },
    async upsertLink(platform, externalUserId, clerkUserId) {
      rows.set(key(platform, externalUserId), clerkUserId);
    },
  };
}
