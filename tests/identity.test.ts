import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDrizzleChannelStore,
  createMemoryChannelStore,
} from "../src/identity.ts";

test("memory store: unknown telegram user has no Clerk link", async () => {
  const store = createMemoryChannelStore();
  assert.equal(await store.findClerkUserId("telegram", "1234"), null);
});

test("memory store: saved link is found by telegram user id", async () => {
  const store = createMemoryChannelStore();
  await store.upsertLink("telegram", "1234", "user_abc");
  assert.equal(await store.findClerkUserId("telegram", "1234"), "user_abc");
});

test("memory store: re-linking the same telegram user overwrites the Clerk user", async () => {
  const store = createMemoryChannelStore();
  await store.upsertLink("telegram", "1234", "user_abc");
  await store.upsertLink("telegram", "1234", "user_xyz");
  assert.equal(await store.findClerkUserId("telegram", "1234"), "user_xyz");
});

test("memory store: links are scoped per platform", async () => {
  const store = createMemoryChannelStore();
  await store.upsertLink("telegram", "1234", "user_abc");
  assert.equal(await store.findClerkUserId("whatsapp", "1234"), null);
});

test("drizzle store: maps a found row to its Clerk user id", async () => {
  const seen: string[] = [];
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            seen.push("select");
            return [{ clerkUserId: "user_abc" }];
          },
        }),
      }),
    }),
    insert: () => ({
      values: () => ({
        onConflictDoUpdate: async () => {
          seen.push("upsert");
        },
      }),
    }),
  };
  const store = createDrizzleChannelStore(fakeDb as never);
  assert.equal(await store.findClerkUserId("telegram", "1234"), "user_abc");
  await store.upsertLink("telegram", "1234", "user_abc");
  assert.deepEqual(seen, ["select", "upsert"]);
});

test("drizzle store: no rows means not linked", async () => {
  const fakeDb = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [] }),
      }),
    }),
    insert: () => {
      throw new Error("insert must not be called by findClerkUserId");
    },
  };
  const store = createDrizzleChannelStore(fakeDb as never);
  assert.equal(await store.findClerkUserId("telegram", "9999"), null);
});
