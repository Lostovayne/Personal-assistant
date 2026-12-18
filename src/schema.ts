import { sql } from 'drizzle-orm';
import { pgTable, text, timestamp, uniqueIndex, check } from 'drizzle-orm/pg-core';

export const channelIdentifiers = pgTable(
  'channel_identifiers',
  {
    platform: text('platform').notNull(),
    externalUserId: text('external_user_id').notNull(),
    clerkUserId: text('clerk_user_id').notNull(),
    linkedAt: timestamp('linked_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // Only "telegram" is allowed for now
    check('channel_identifiers_platform_telegram_only', sql`${table.platform} = 'telegram'`),
    // One Clerk user per external account: re-linking upserts onto this key.
    uniqueIndex('channel_identifiers_platform_external_user_id_unique').on(table.platform, table.externalUserId),
  ],
);
