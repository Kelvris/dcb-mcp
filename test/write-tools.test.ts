/**
 * Phase 7 — the write tools (plan §8.4/§8.5, §12).
 *
 * The read suites pin what Warden *reports*; this one pins what it *sends*.
 * Every case is built around the same three promises, in the order `mutate()`
 * makes them:
 *
 *  1. **Nothing is written before the checks pass.** The fixture bot's
 *     `@everyone` bitfield deliberately lacks `ManageMessages`,
 *     `ManageThreads`, `CreatePublicThreads`, `CreatePrivateThreads` and
 *     `SendMessagesInThreads`, so each gated tool has an observable
 *     `missing_permission` failure — and the test asserts the underlying
 *     discord.js method / REST route was never called. A regression that
 *     reorders `execute` ahead of `preflight` fails here, not in production.
 *  2. **A dry run is the same checks without the write.** `would_perform`
 *     carries the tool, the curated params and `"all passed"` — and the
 *     spy proves the write did not happen.
 *  3. **The audit reason is a header, not prose.** Discord records the
 *     operator's `reason` only through `X-Audit-Log-Reason`, so the tests
 *     assert the exact `warden:<tool> — <reason>` string reaches the
 *     `reason` parameter of the discord.js call or the REST options — and
 *     that thread-membership calls (which Discord does not audit) send none.
 *
 * Ownership is the other axis: `edit_message` / `delete_message` /
 * `crosspost_message` need `ManageMessages` only for somebody else's
 * message, and `manage_thread edit` lets a thread's creator through without
 * `ManageThreads`. Those are decided in `refinePermissions` from a fetched
 * message / resolved thread, so each has both halves tested: own (allowed
 * without the flag) and other's (refused without it).
 *
 * Fixtures are real discord.js objects built from raw payloads via
 * `construct`, exactly as `read-tools.test.ts` does — the tools read
 * discord.js' own getters (`archived`, `locked`, `ownerId`, `poll`), and a
 * hand-rolled double would test our assumptions instead of the library.
 */

import type {
  DMChannel,
  FetchPinnedMessagesResponse,
  ForumChannel,
  Message,
  NewsChannel,
  PublicThreadChannel,
  TextChannel,
  ThreadChannel,
} from "discord.js";
import {
  ChannelType,
  DMChannel as DiscordDMChannel,
  ForumChannel as DiscordForumChannel,
  Message as DiscordMessage,
  NewsChannel as DiscordNewsChannel,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
  SnowflakeUtil,
  ThreadChannel as DiscordThreadChannel,
} from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import type { ToolContext } from "../src/tools/context.js";
import {
  bulkDeleteMessages,
  crosspostMessage,
  deleteMessage,
  editMessage,
  getPollResults,
  managePins,
  manageReactions,
  sendMessage,
} from "../src/tools/messages.js";
import { manageThread } from "../src/tools/threads.js";
import type { ToolResult } from "../src/shared/result.js";

import {
  BOT_ID,
  GENERAL,
  GUILD_ID,
  MEMBER_ID,
  OWNER_ID,
  THREAD,
  VOICE,
  WARDEN_ROLE,
  construct,
  expectFailure,
  expectNotes,
  expectOk,
  makeContext,
} from "./fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

const MESSAGE_ID = "500000000000000010";
const DM_ID = "700000000000000001";
const NEWS = "400000000000000006";
const FORUM = "400000000000000007";
const FORUM_TAG = "600000000000000001";
const BOT_THREAD = "900000000000000071";
const ARCHIVED_THREAD = "900000000000000072";

/** The one-server setup plan §8 assumes: `WARDEN_GUILD_ID` names the guild. */
function makeCtx(env: Record<string, string> = {}): ToolContext {
  return makeContext({
    config: loadConfig({
      DISCORD_BOT_TOKEN: "unit-test-token",
      WARDEN_GUILD_ID: GUILD_ID,
      ...env,
    }),
  });
}

function guildOf(ctx: ToolContext) {
  const guild = ctx.discord.client.guilds.cache.get(GUILD_ID);
  if (guild === undefined) throw new Error("fixture guild is missing");
  return guild;
}

function generalOf(ctx: ToolContext): TextChannel {
  const channel = guildOf(ctx).channels.cache.get(GENERAL);
  if (!channel || !channel.isTextBased()) {
    throw new Error("fixture text channel is missing");
  }
  return channel as TextChannel;
}

function threadOf(ctx: ToolContext, id = THREAD): ThreadChannel {
  const channel = guildOf(ctx).channels.cache.get(id);
  if (!channel || !channel.isThread()) {
    throw new Error(`fixture thread ${id} is missing`);
  }
  return channel;
}

/**
 * Grant the bot permissions the fixture bitfield deliberately omits.
 *
 * The fixture's `Warden` role carries no permissions, so the bot's effective
 * set is exactly `@everyone`'s — which is what makes the refusal cases
 * observable. Replacing that role's bitfield is enough for
 * `GuildChannel.permissionsFor()` to see it: discord.js computes the member's
 * permissions from `member.roles.cache` on every call, so the next preflight
 * reads the new value. No mock of the guard layer is involved — the real
 * permission arithmetic still runs.
 */
function grantBot(ctx: ToolContext, ...bits: bigint[]): void {
  const role = guildOf(ctx).roles.cache.get(WARDEN_ROLE);
  if (role === undefined) throw new Error("fixture role is missing");
  replacePermissions(role, (current) =>
    bits.reduce((acc, bit) => acc | bit, current),
  );
}

/**
 * The mirror image: take bits away, so a missing grant is observable.
 *
 * Revokes from `@everyone`, not from the `Warden` role: the fixture's
 * `@everyone` bitfield is where the bot's baseline permissions live, and
 * removing a bit from a role that never had it changes nothing. (The `Warden`
 * role is kept as the grant target because adding is additive either way.)
 */
function revokeBot(ctx: ToolContext, ...bits: bigint[]): void {
  replacePermissions(guildOf(ctx).roles.everyone, (current) =>
    bits.reduce((acc, bit) => acc & ~bit, current),
  );
}

function replacePermissions(
  role: { permissions: PermissionsBitField },
  next: (current: bigint) => bigint,
): void {
  (role as { permissions: PermissionsBitField }).permissions =
    new PermissionsBitField(next(role.permissions.bitfield)).freeze();
}

/** A real discord.js message on the fixture guild, as a fetch would return it. */
function makeMessage(
  ctx: ToolContext,
  overrides: {
    id?: string;
    channelId?: string;
    authorId?: string;
    content?: string;
    poll?: Record<string, unknown>;
  } = {},
): Message<true> {
  const guild = guildOf(ctx);
  const channel = guild.channels.cache.get(overrides.channelId ?? GENERAL);
  if (!channel) throw new Error("fixture channel is missing");
  return construct<Message<true>>(
    DiscordMessage,
    ctx.discord.client,
    {
      id: overrides.id ?? MESSAGE_ID,
      channel_id: channel.id,
      guild_id: GUILD_ID,
      type: 0,
      author: {
        id: overrides.authorId ?? BOT_ID,
        username: "warden",
        discriminator: "0",
      },
      content: overrides.content ?? "hello from the test",
      timestamp: "2026-01-01T00:00:00.000Z",
      edited_timestamp: null,
      tts: false,
      mention_everyone: false,
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
      ...(overrides.poll ? { poll: overrides.poll } : {}),
    },
    channel,
  );
}

/** A thread cached exactly as discord.js caches one, for the mutation paths. */
function addThread(
  ctx: ToolContext,
  options: {
    id: string;
    ownerId?: string;
    archived?: boolean;
    locked?: boolean;
    type?: ChannelType;
  },
): PublicThreadChannel<false> {
  const guild = guildOf(ctx);
  const thread = construct<PublicThreadChannel<false>>(
    DiscordThreadChannel,
    guild,
    {
      id: options.id,
      type: options.type ?? ChannelType.PublicThread,
      name: "test-thread",
      parent_id: GENERAL,
      owner_id: options.ownerId ?? OWNER_ID,
      message_count: 0,
      total_message_sent: 0,
      flags: 0,
      member_count: 1,
      thread_metadata: {
        archived: options.archived ?? false,
        ...(options.archived
          ? { archive_timestamp: "2026-01-01T00:00:00.000Z" }
          : {}),
        locked: options.locked ?? false,
        auto_archive_duration: 1440,
      },
      last_message_id: null,
    },
    ctx.discord.client,
  );
  guild.channels.cache.set(thread.id, thread);
  return thread;
}

/** An announcement channel — the only place `crosspost_message` applies. */
function addNewsChannel(ctx: ToolContext): NewsChannel {
  const guild = guildOf(ctx);
  const channel = construct<NewsChannel>(
    DiscordNewsChannel,
    guild,
    {
      id: NEWS,
      type: ChannelType.GuildAnnouncement,
      name: "news",
      position: 2,
      permission_overwrites: [],
      topic: null,
      nsfw: false,
    },
    ctx.discord.client,
  );
  guild.channels.cache.set(channel.id, channel);
  return channel;
}

/** A forum channel with one usable tag, for the post-creation rules. */
function addForumChannel(ctx: ToolContext): ForumChannel {
  const guild = guildOf(ctx);
  const channel = construct<ForumChannel>(
    DiscordForumChannel,
    guild,
    {
      id: FORUM,
      type: ChannelType.GuildForum,
      name: "forum",
      position: 3,
      permission_overwrites: [],
      available_tags: [
        { id: FORUM_TAG, name: "bug", moderated: false, emoji: null },
      ],
    },
    ctx.discord.client,
  );
  guild.channels.cache.set(channel.id, channel);
  return channel;
}

/** `expectOk` plus the `performed` action name, which most writes assert. */
function expectPerformed(
  result: ToolResult,
  performed: string,
): Record<string, unknown> {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error}: ${result.message}`);
  }
  expect(result.performed).toBe(performed);
  return result.data as Record<string, unknown>;
}

/** The `would_perform` payload of a dry run, checked for the shared shape. */
function wouldPerform(result: ToolResult): Record<string, unknown> {
  const data = expectOk(result);
  const would = data.would_perform as Record<string, unknown> | undefined;
  if (would === undefined) throw new Error("expected would_perform");
  expect(would.checks).toBe("all passed");
  return would;
}

/**
 * Replace an overloaded `fetch` with a plain `vi.fn`.
 *
 * `GuildMessageManager.fetch` has two overloads — one message, one page —
 * and `vi.spyOn(...).mockResolvedValue` types against the *last* one, so a
 * single message is rejected even though that is the overload the tools call.
 * Replacing the instance method sidesteps the overload set entirely; each
 * test builds its own context, so there is nothing to restore.
 */
function stubFetch(target: object, value: unknown) {
  const spy = vi.fn().mockResolvedValue(value);
  (target as { fetch: unknown }).fetch = spy;
  return spy;
}

// ---------------------------------------------------------------------------
// send_message
// ---------------------------------------------------------------------------

describe("send_message", () => {
  it("sends through the channel and returns the serialized message", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const sent = makeMessage(ctx, { content: "hello" });
    const send = vi.spyOn(general, "send").mockResolvedValue(sent);

    const result = await sendMessage(ctx, {
      channel_id: GENERAL,
      content: "hello",
    });
    const data = expectPerformed(result, "message.send");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: "hello" }));
    expect(data.message).toMatchObject({ id: sent.id, content: "hello" });
  });

  it("dry_run reports would_perform and never calls send", async () => {
    const ctx = makeCtx();
    const send = vi.spyOn(generalOf(ctx), "send");

    const result = await sendMessage(ctx, {
      channel_id: GENERAL,
      content: "hello",
      dry_run: true,
    });
    const would = wouldPerform(result);
    expect(would.tool).toBe("send_message");
    expect(would.params).toMatchObject({ channel_id: GENERAL, content: "hello" });
    expect(send).not.toHaveBeenCalled();
  });

  it("honours WARDEN_DRY_RUN even without the argument", async () => {
    const ctx = makeCtx({ WARDEN_DRY_RUN: "true" });
    const send = vi.spyOn(generalOf(ctx), "send");

    const result = await sendMessage(ctx, {
      channel_id: GENERAL,
      content: "hello",
    });
    expect(wouldPerform(result).tool).toBe("send_message");
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses an empty payload before touching Discord", async () => {
    const ctx = makeCtx();
    const send = vi.spyOn(generalOf(ctx), "send");

    const error = expectFailure(
      await sendMessage(ctx, { channel_id: GENERAL, content: "   " }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/needs something to send/);
    expect(send).not.toHaveBeenCalled();
  });

  it("reports the missing permission and never sends", async () => {
    const ctx = makeCtx();
    revokeBot(ctx, PermissionFlagsBits.SendMessages);
    const send = vi.spyOn(generalOf(ctx), "send");

    const error = expectFailure(
      await sendMessage(ctx, { channel_id: GENERAL, content: "hello" }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("SendMessages");
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for SendTTSMessages only when tts is requested", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await sendMessage(ctx, {
        channel_id: GENERAL,
        content: "hello",
        tts: true,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toEqual(["SendTTSMessages"]);
  });
});

// ---------------------------------------------------------------------------
// edit_message
// ---------------------------------------------------------------------------

describe("edit_message", () => {
  it("edits Warden's own message without ManageMessages", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { authorId: BOT_ID });
    stubFetch(general.messages, message);
    const edit = vi
      .spyOn(message, "edit")
      .mockResolvedValue(makeMessage(ctx, { content: "edited" }));

    const result = await editMessage(ctx, {
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      content: "edited",
    });
    expectPerformed(result, "message.edit");
    expect(edit).toHaveBeenCalledWith(expect.objectContaining({ content: "edited" }));
  });

  it("refuses somebody else's message flags without ManageMessages", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { authorId: MEMBER_ID });
    stubFetch(general.messages, message);
    const edit = vi.spyOn(message, "edit");

    const error = expectFailure(
      await editMessage(ctx, {
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
        suppress_embeds: true,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageMessages");
    expect(edit).not.toHaveBeenCalled();
  });

  it("edits somebody else's message flags once ManageMessages is granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageMessages);
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { authorId: MEMBER_ID });
    stubFetch(general.messages, message);
    const edit = vi.spyOn(message, "edit").mockResolvedValue(message);

    const result = await editMessage(ctx, {
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      suppress_embeds: true,
    });
    expectPerformed(result, "message.edit");
    expect(edit).toHaveBeenCalled();
  });

  it("dry_run still runs the ownership probe but never edits flags", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageMessages);
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { authorId: MEMBER_ID });
    const fetch = stubFetch(general.messages, message);
    const edit = vi.spyOn(message, "edit");

    const result = await editMessage(ctx, {
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      suppress_embeds: true,
      dry_run: true,
    });
    expect(wouldPerform(result).tool).toBe("edit_message");
    expect(fetch).toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("refuses close_poll on a message that has no poll", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const message = makeMessage(ctx);
    stubFetch(general.messages, message);

    const error = expectFailure(
      await editMessage(ctx, {
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
        close_poll: true,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/has no poll/);
  });
});

// ---------------------------------------------------------------------------
// delete_message
// ---------------------------------------------------------------------------

describe("delete_message", () => {
  it("deletes Warden's own message with the audit reason header", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { authorId: BOT_ID });
    stubFetch(general.messages, message);
    const rest = vi
      .spyOn(ctx.discord.client.rest, "delete")
      .mockResolvedValue(undefined);

    const result = await deleteMessage(ctx, {
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      reason: "cleanup",
    });
    const data = expectPerformed(result, "message.delete");
    expect(data.deleted).toBe(true);
    expect(rest).toHaveBeenCalledWith(
      Routes.channelMessage(GENERAL, MESSAGE_ID),
      { reason: "warden:delete_message — cleanup" },
    );
  });

  it("refuses somebody else's message without ManageMessages", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { authorId: MEMBER_ID });
    stubFetch(general.messages, message);
    const rest = vi.spyOn(ctx.discord.client.rest, "delete");

    const error = expectFailure(
      await deleteMessage(ctx, { channel_id: GENERAL, message_id: MESSAGE_ID }),
    );
    expect(error.error).toBe("missing_permission");
    expect(rest).not.toHaveBeenCalled();
  });

  it("dry_run reports would_perform and never deletes", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    stubFetch(general.messages, makeMessage(ctx));
    const rest = vi.spyOn(ctx.discord.client.rest, "delete");

    const result = await deleteMessage(ctx, {
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      dry_run: true,
    });
    expect(wouldPerform(result).tool).toBe("delete_message");
    expect(rest).not.toHaveBeenCalled();
  });

  it("deletes a DM through the no-guild path", async () => {
    const ctx = makeCtx();
    const dm = construct<DMChannel>(DiscordDMChannel, ctx.discord.client, {
      id: DM_ID,
      type: ChannelType.DM,
      recipients: [],
    });
    vi.spyOn(ctx.discord.client.channels, "fetch").mockResolvedValue(dm);
    // The message must be Warden's own to pass the ownership probe
    const message = makeMessage(ctx, { authorId: BOT_ID });
    stubFetch(dm.messages, message);
    const rest = vi
      .spyOn(ctx.discord.client.rest, "delete")
      .mockResolvedValue(undefined);

    const result = await deleteMessage(ctx, {
      channel_id: DM_ID,
      message_id: MESSAGE_ID,
    });
    expectPerformed(result, "message.delete");
    // No guild means no audit log — the header is deliberately absent.
    expect(rest).toHaveBeenCalledWith(Routes.channelMessage(DM_ID, MESSAGE_ID));
  });
});

// ---------------------------------------------------------------------------
// bulk_delete_messages
// ---------------------------------------------------------------------------

describe("bulk_delete_messages", () => {
  // Discord refuses ids older than 14 days, and a snowflake carries its
  // creation time — so these must be minted now, not copied from the fixture.
  // `generate()` answers a bigint in this discord.js version; the tool's
  // schema is string ids, so the decimal form is what goes in.
  const ids = [
    SnowflakeUtil.generate().toString(),
    SnowflakeUtil.generate().toString(),
  ];

  it("refuses without ManageMessages and never posts the bulk route", async () => {
    const ctx = makeCtx();
    const rest = vi.spyOn(ctx.discord.client.rest, "post");

    const error = expectFailure(
      await bulkDeleteMessages(ctx, { channel_id: GENERAL, message_ids: ids }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageMessages");
    expect(rest).not.toHaveBeenCalled();
  });

  it("bulk-deletes with the audit reason header", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageMessages);
    const rest = vi
      .spyOn(ctx.discord.client.rest, "post")
      .mockResolvedValue(undefined);

    const result = await bulkDeleteMessages(ctx, {
      channel_id: GENERAL,
      message_ids: ids,
      reason: "spam",
    });
    const data = expectPerformed(result, "message.bulk_delete");
    expect(data.deleted).toBe(2);
    expect(rest).toHaveBeenCalledWith(Routes.channelBulkDelete(GENERAL), {
      body: { messages: ids },
      reason: "warden:bulk_delete_messages — spam",
    });
  });

  it("validates the id count after the permission layer", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageMessages);

    const error = expectFailure(
      await bulkDeleteMessages(ctx, {
        channel_id: GENERAL,
        message_ids: [MESSAGE_ID],
      }),
    );
    expect(error.error).toBe("invalid_input");
  });

  it("dry_run reports would_perform and never posts", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageMessages);
    const rest = vi.spyOn(ctx.discord.client.rest, "post");

    const result = await bulkDeleteMessages(ctx, {
      channel_id: GENERAL,
      message_ids: ids,
      dry_run: true,
    });
    const would = wouldPerform(result);
    expect(would.tool).toBe("bulk_delete_messages");
    expect(would.params).toMatchObject({ count: 2 });
    expect(rest).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// crosspost_message
// ---------------------------------------------------------------------------

describe("crosspost_message", () => {
  it("refuses a channel that is not an announcement channel", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await crosspostMessage(ctx, {
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/not an announcement channel/);
  });

  it("publishes Warden's own message without ManageMessages", async () => {
    const ctx = makeCtx();
    const news = addNewsChannel(ctx);
    const message = makeMessage(ctx, { channelId: NEWS, authorId: BOT_ID });
    // The constructed message doesn't properly compute crosspostable — force it
    vi.spyOn(message, "crosspostable", "get").mockReturnValue(true);
    stubFetch(news.messages, message);
    const crosspost = vi.spyOn(message, "crosspost").mockResolvedValue(message);

    const result = await crosspostMessage(ctx, {
      channel_id: NEWS,
      message_id: MESSAGE_ID,
    });
    expectPerformed(result, "message.crosspost");
    expect(crosspost).toHaveBeenCalled();
  });

  it("refuses somebody else's message without ManageMessages", async () => {
    const ctx = makeCtx();
    const news = addNewsChannel(ctx);
    const message = makeMessage(ctx, { channelId: NEWS, authorId: MEMBER_ID });
    vi.spyOn(message, "crosspostable", "get").mockReturnValue(true);
    stubFetch(news.messages, message);
    const crosspost = vi.spyOn(message, "crosspost");

    const error = expectFailure(
      await crosspostMessage(ctx, { channel_id: NEWS, message_id: MESSAGE_ID }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageMessages");
    expect(crosspost).not.toHaveBeenCalled();
  });

  it("dry_run reports would_perform and never crossposts", async () => {
    const ctx = makeCtx();
    const news = addNewsChannel(ctx);
    const message = makeMessage(ctx, { channelId: NEWS, authorId: BOT_ID });
    vi.spyOn(message, "crosspostable", "get").mockReturnValue(true);
    stubFetch(news.messages, message);
    const crosspost = vi.spyOn(message, "crosspost");

    const result = await crosspostMessage(ctx, {
      channel_id: NEWS,
      message_id: MESSAGE_ID,
      dry_run: true,
    });
    expect(wouldPerform(result).tool).toBe("crosspost_message");
    expect(crosspost).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// manage_pins
// ---------------------------------------------------------------------------

describe("manage_pins", () => {
  function stubPins(ctx: ToolContext, count = 2, hasMore = false) {
    const general = generalOf(ctx);
    const items = Array.from({ length: count }, (_, index) => ({
      pinnedAt: new Date(`2026-01-0${index + 1}T00:00:00.000Z`),
      message: makeMessage(ctx, {
        id: `50000000000000002${index}`,
        content: `pin ${index}`,
      }),
    }));
    return vi.spyOn(general.messages, "fetchPins").mockResolvedValue({
      items,
      hasMore,
    } as unknown as FetchPinnedMessagesResponse<true>);
  }

  /** Like `stubPins`, but returns an empty page once `unpin` removes pins. */
  function stubDrainingPins(ctx: ToolContext, count = 2) {
    const general = generalOf(ctx);
    let remaining = count;
    const items = Array.from({ length: count }, (_, index) => ({
      pinnedAt: new Date(`2026-01-0${index + 1}T00:00:00.000Z`),
      message: makeMessage(ctx, {
        id: `50000000000000002${index}`,
        content: `pin ${index}`,
      }),
    }));
    vi.spyOn(general.messages, "fetchPins").mockImplementation(async () => {
      return {
        items: items.slice(0, remaining),
        hasMore: false,
      } as unknown as FetchPinnedMessagesResponse<true>;
    });
    // Each unpin acknowledges by dropping one pin from the next page.
    vi.spyOn(general.messages, "unpin").mockImplementation(async () => {
      remaining = Math.max(0, remaining - 1);
    });
  }

  it("lists pins without needing ManageMessages", async () => {
    const ctx = makeCtx();
    stubPins(ctx);

    const result = await managePins(ctx, { action: "list", channel_id: GENERAL });
    const data = expectPerformed(result, "pin.list");
    expect(data.count).toBe(2);
    expect((data.pins as unknown[]).length).toBe(2);
  });

  it("trims a pin page with limit", async () => {
    const ctx = makeCtx();
    stubPins(ctx);

    const data = expectOk(
      await managePins(ctx, { action: "list", channel_id: GENERAL, limit: 1 }),
    );
    expect(data.count).toBe(1);
  });

  it("says plainly that a full pin page has no cursor", async () => {
    const ctx = makeCtx();
    stubPins(ctx, 2, true);

    const result = await managePins(ctx, {
      action: "list",
      channel_id: GENERAL,
    });
    // Discord's pin list is one page: the note must not imply a next cursor
    // exists, because there is none to pass.
    expect(expectNotes(result).join(" ")).toMatch(/no cursor/);
  });

  it("refuses to pin without ManageMessages", async () => {
    const ctx = makeCtx();
    const pin = vi.spyOn(generalOf(ctx).messages, "pin");

    const error = expectFailure(
      await managePins(ctx, {
        action: "pin",
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(pin).not.toHaveBeenCalled();
  });

  it("pins with the audit reason header once PinMessages is granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.PinMessages | PermissionFlagsBits.ReadMessageHistory);
    const pin = vi
      .spyOn(generalOf(ctx).messages, "pin")
      .mockResolvedValue(undefined);

    const result = await managePins(ctx, {
      action: "pin",
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      reason: "announce",
    });
    expectPerformed(result, "pin.pin");
    expect(pin).toHaveBeenCalledWith(
      MESSAGE_ID,
      "warden:manage_pins — announce",
    );
  });

  it("unpins every pin, one call each, with the reason", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.PinMessages | PermissionFlagsBits.ReadMessageHistory);
    stubDrainingPins(ctx);
    const unpin = vi.spyOn(generalOf(ctx).messages, "unpin");

    const result = await managePins(ctx, {
      action: "unpin_all",
      channel_id: GENERAL,
      reason: "cleanup",
    });
    const data = expectPerformed(result, "pin.unpin_all");
    expect(data.unpinned).toBe(2);
    expect(unpin).toHaveBeenCalledTimes(2);
    expect(unpin).toHaveBeenCalledWith(
      "500000000000000020",
      "warden:manage_pins — cleanup",
    );
  });

  it("dry_run reports would_perform and never pins", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.PinMessages | PermissionFlagsBits.ReadMessageHistory);
    const pin = vi.spyOn(generalOf(ctx).messages, "pin");

    const result = await managePins(ctx, {
      action: "pin",
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      dry_run: true,
    });
    expect(wouldPerform(result).tool).toBe("manage_pins");
    expect(pin).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// manage_reactions
// ---------------------------------------------------------------------------

describe("manage_reactions", () => {
  it("adds a reaction (AddReactions is in the fixture bitfield)", async () => {
    const ctx = makeCtx();
    const react = vi
      .spyOn(generalOf(ctx).messages, "react")
      .mockResolvedValue(undefined);

    const result = await manageReactions(ctx, {
      action: "add",
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      emoji: "👍",
    });
    expectPerformed(result, "reaction.add");
    expect(react).toHaveBeenCalledWith(MESSAGE_ID, "👍");
  });

  it("removes Warden's own reaction without ManageMessages", async () => {
    const ctx = makeCtx();
    const rest = vi
      .spyOn(ctx.discord.client.rest, "delete")
      .mockResolvedValue(undefined);

    const result = await manageReactions(ctx, {
      action: "remove",
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      emoji: "👍",
    });
    expectPerformed(result, "reaction.remove");
    expect(rest).toHaveBeenCalledWith(
      Routes.channelMessageOwnReaction(
        GENERAL,
        MESSAGE_ID,
        encodeURIComponent("👍"),
      ),
    );
  });

  it("refuses to remove somebody else's reaction without ManageMessages", async () => {
    const ctx = makeCtx();
    const rest = vi.spyOn(ctx.discord.client.rest, "delete");

    const error = expectFailure(
      await manageReactions(ctx, {
        action: "remove",
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
        emoji: "👍",
        user_id: MEMBER_ID,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageMessages");
    expect(rest).not.toHaveBeenCalled();
  });

  it("refuses remove_emoji without ManageMessages", async () => {
    const ctx = makeCtx();
    const rest = vi.spyOn(ctx.discord.client.rest, "delete");

    const error = expectFailure(
      await manageReactions(ctx, {
        action: "remove_emoji",
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
        emoji: "👍",
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(rest).not.toHaveBeenCalled();
  });

  it("refuses remove_all without ManageMessages", async () => {
    const ctx = makeCtx();
    const rest = vi.spyOn(ctx.discord.client.rest, "delete");

    const error = expectFailure(
      await manageReactions(ctx, {
        action: "remove_all",
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(rest).not.toHaveBeenCalled();
  });

  it("pages reaction users with limit and after, without a preflight", async () => {
    const ctx = makeCtx();
    const rest = vi.spyOn(ctx.discord.client.rest, "get").mockResolvedValue([
      { id: MEMBER_ID, username: "bob", discriminator: "0", flags: 0 },
    ]);

    const result = await manageReactions(ctx, {
      action: "get_reaction_users",
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      emoji: "👍",
      limit: 50,
      after: "100000000000000000",
    });
    const data = expectPerformed(result, "reaction.users");
    expect(data.count).toBe(1);
    expect(data.nextAfter).toBe(MEMBER_ID);
    expect(rest).toHaveBeenCalledWith(
      Routes.channelMessageReaction(
        GENERAL,
        MESSAGE_ID,
        encodeURIComponent("👍"),
      ),
      { query: expect.any(URLSearchParams) },
    );
    const query = rest.mock.calls[0]?.[1]?.query as URLSearchParams;
    expect(query.get("limit")).toBe("50");
    expect(query.get("after")).toBe("100000000000000000");
  });

  it("refuses a bare snowflake as an emoji", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await manageReactions(ctx, {
        action: "remove",
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
        emoji: "500000000000000010",
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/not an emoji/);
  });

  it("dry_run reports would_perform and never reacts", async () => {
    const ctx = makeCtx();
    const react = vi.spyOn(generalOf(ctx).messages, "react");

    const result = await manageReactions(ctx, {
      action: "add",
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
      emoji: "👍",
      dry_run: true,
    });
    expect(wouldPerform(result).tool).toBe("manage_reactions");
    expect(react).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// get_poll_results
// ---------------------------------------------------------------------------

describe("get_poll_results", () => {
  const poll = {
    question: { text: "Lunch?" },
    answers: [
      { answer_id: 1, poll_media: { text: "Pizza" } },
      { answer_id: 2, poll_media: { text: "Sushi" } },
    ],
    expiry: "2999-01-01T00:00:00.000Z",
    allow_multiselect: false,
    layout_type: 1,
    results: {
      is_finalized: false,
      answer_counts: [
        { id: 1, count: 3, me_voted: false },
        { id: 2, count: 1, me_voted: false },
      ],
    },
  };

  it("returns live counts for a message that carries a poll", async () => {
    const ctx = makeCtx();
    const general = generalOf(ctx);
    const message = makeMessage(ctx, { poll });
    const fetch = stubFetch(general.messages, message);

    const result = await getPollResults(ctx, {
      channel_id: GENERAL,
      message_id: MESSAGE_ID,
    });
    const data = expectPerformed(result, "poll.results");
    expect(data.question).toBe("Lunch?");
    expect(data.expired).toBe(false);
    expect(data.answers).toEqual([
      { id: 1, text: "Pizza", emoji: null, voteCount: 3 },
      { id: 2, text: "Sushi", emoji: null, voteCount: 1 },
    ]);
    // The whole point is live numbers, so the fetch bypasses the cache.
    expect(fetch).toHaveBeenCalledWith({
      message: MESSAGE_ID,
      force: true,
    });
  });

  it("refuses a message with no poll", async () => {
    const ctx = makeCtx();
    stubFetch(generalOf(ctx).messages, makeMessage(ctx));

    const error = expectFailure(
      await getPollResults(ctx, {
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/has no poll/);
  });

  it("names an answer id this poll does not have", async () => {
    const ctx = makeCtx();
    stubFetch(generalOf(ctx).messages, makeMessage(ctx, { poll }));

    const error = expectFailure(
      await getPollResults(ctx, {
        channel_id: GENERAL,
        message_id: MESSAGE_ID,
        answer_id: 9,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.details?.available).toEqual([1, 2]);
  });
});

// ---------------------------------------------------------------------------
// manage_thread — mutations
// ---------------------------------------------------------------------------

describe("manage_thread mutations", () => {
  /** A standalone/public thread as the create calls would return it. */
  function createdThread(
    ctx: ToolContext,
    type: ChannelType.PublicThread | ChannelType.PrivateThread = ChannelType.PublicThread,
  ): PublicThreadChannel<false> {
    const guild = guildOf(ctx);
    return construct<PublicThreadChannel<false>>(
      DiscordThreadChannel,
      guild,
      {
        id: "900000000000000080",
        type,
        name: "new-thread",
        parent_id: GENERAL,
        owner_id: BOT_ID,
        message_count: 0,
        total_message_sent: 0,
        flags: 0,
        member_count: 1,
        thread_metadata: { archived: false, auto_archive_duration: 1440 },
        last_message_id: null,
      },
      ctx.discord.client,
    );
  }

  it("requires channel_id and name before resolving anything", async () => {
    const ctx = makeCtx();
    const missingChannel = expectFailure(
      await manageThread(ctx, { action: "create", name: "new" }),
    );
    expect(missingChannel.error).toBe("invalid_input");
    expect(missingChannel.message).toMatch(/channel_id/);

    const missingName = expectFailure(
      await manageThread(ctx, { action: "create", channel_id: GENERAL }),
    );
    expect(missingName.error).toBe("invalid_input");
    expect(missingName.message).toMatch(/name/);
  });

  it("requires ManageThreads to delete a thread", async () => {
    const ctx = makeCtx();
    const thread = threadOf(ctx);
    const remove = vi.spyOn(thread, "delete");

    const error = expectFailure(
      await manageThread(ctx, { action: "delete", thread_id: THREAD }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageThreads");
    expect(remove).not.toHaveBeenCalled();
  });

  it("deletes with the audit reason once ManageThreads is granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageThreads);
    const thread = threadOf(ctx);
    const remove = vi.spyOn(thread, "delete").mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "delete",
      thread_id: THREAD,
      reason: "cleanup",
    });
    const data = expectPerformed(result, "thread.delete");
    expect(data.deleted).toBe(true);
    expect(remove).toHaveBeenCalledWith("warden:manage_thread — cleanup");
  });

  it("refuses a text channel where a thread id is required", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await manageThread(ctx, { action: "delete", thread_id: GENERAL }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/is not a thread/);
  });

  it("refuses to create in a channel that holds no threads", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await manageThread(ctx, {
        action: "create",
        channel_id: VOICE,
        name: "new",
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/has no threads/);
  });

  it("needs CreatePublicThreads for a standalone thread", async () => {
    const ctx = makeCtx();
    const create = vi.spyOn(generalOf(ctx).threads, "create");

    const error = expectFailure(
      await manageThread(ctx, {
        action: "create",
        channel_id: GENERAL,
        name: "new",
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("CreatePublicThreads");
    expect(create).not.toHaveBeenCalled();
  });

  it("creates a public thread with the audit reason once granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.CreatePublicThreads);
    const thread = createdThread(ctx);
    const create = vi
      .spyOn(generalOf(ctx).threads, "create")
      .mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "create",
      channel_id: GENERAL,
      name: "new",
      reason: "spawn",
    });
    const data = expectPerformed(result, "thread.create");
    expect(data.thread).toMatchObject({ id: thread.id });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "new",
        type: ChannelType.PublicThread,
        reason: "warden:manage_thread — spawn",
      }),
    );
  });

  it("creates a private thread under CreatePrivateThreads", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.CreatePrivateThreads);
    const thread = createdThread(ctx, ChannelType.PrivateThread);
    const create = vi
      .spyOn(generalOf(ctx).threads, "create")
      .mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "create",
      channel_id: GENERAL,
      name: "new",
      type: "private",
    });
    expectPerformed(result, "thread.create");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ type: ChannelType.PrivateThread }),
    );
  });

  it("dry_run reports would_perform and never creates", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.CreatePublicThreads);
    const create = vi.spyOn(generalOf(ctx).threads, "create");

    const result = await manageThread(ctx, {
      action: "create",
      channel_id: GENERAL,
      name: "new",
      dry_run: true,
    });
    const would = wouldPerform(result);
    expect(would.tool).toBe("manage_thread");
    expect(would.params).toMatchObject({ channel_id: GENERAL, name: "new" });
    expect(create).not.toHaveBeenCalled();
  });

  it("requires a start message in an announcement channel", async () => {
    const ctx = makeCtx();
    addNewsChannel(ctx);

    const error = expectFailure(
      await manageThread(ctx, {
        action: "create",
        channel_id: NEWS,
        name: "new",
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/announcement channel/);
  });

  it("creates an announcement thread from a message once granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.CreatePublicThreads);
    const news = addNewsChannel(ctx);
    const thread = createdThread(ctx);
    const create = vi.spyOn(news.threads, "create").mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "create",
      channel_id: NEWS,
      name: "new",
      from_message_id: MESSAGE_ID,
    });
    expectPerformed(result, "thread.create");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ startMessage: MESSAGE_ID }),
    );
  });

  it("requires a starter message for a forum post", async () => {
    const ctx = makeCtx();
    addForumChannel(ctx);

    const error = expectFailure(
      await manageThread(ctx, {
        action: "create",
        channel_id: FORUM,
        name: "post",
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/starter message/);
  });

  it("refuses a tag the forum does not have", async () => {
    const ctx = makeCtx();
    addForumChannel(ctx);

    const error = expectFailure(
      await manageThread(ctx, {
        action: "create",
        channel_id: FORUM,
        name: "post",
        message: "body",
        applied_tags: ["600000000000000099"],
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/not available/);
  });

  it("creates a forum post with its starter message and tag", async () => {
    const ctx = makeCtx();
    const forum = addForumChannel(ctx);
    const thread = createdThread(ctx);
    const create = vi
      .spyOn(forum.threads, "create")
      .mockResolvedValue(thread as never);

    const result = await manageThread(ctx, {
      action: "create",
      channel_id: FORUM,
      name: "post",
      message: "body",
      applied_tags: [FORUM_TAG],
    });
    expectPerformed(result, "thread.create");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "post",
        message: { content: "body" },
      }),
    );
  });

  it("requires something to change before an edit", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await manageThread(ctx, { action: "edit", thread_id: THREAD }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/something to change/);
  });

  it("refuses a rename by somebody who is not the creator and lacks ManageThreads", async () => {
    const ctx = makeCtx();
    const thread = threadOf(ctx);
    const edit = vi.spyOn(thread, "edit");

    const error = expectFailure(
      await manageThread(ctx, {
        action: "edit",
        thread_id: THREAD,
        name: "renamed",
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageThreads");
    expect(edit).not.toHaveBeenCalled();
  });

  it("lets the thread's creator rename it without ManageThreads", async () => {
    const ctx = makeCtx();
    const thread = addThread(ctx, { id: BOT_THREAD, ownerId: BOT_ID, type: ChannelType.GuildPrivateThread });
    const edit = vi.spyOn(thread, "edit").mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "edit",
      thread_id: BOT_THREAD,
      name: "renamed",
      reason: "typo",
    });
    expectPerformed(result, "thread.edit");
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "renamed",
        reason: "warden:manage_thread — typo",
      }),
    );
  });

  it("never gives the creator the lock/slowmode exception", async () => {
    const ctx = makeCtx();
    addThread(ctx, { id: BOT_THREAD, ownerId: BOT_ID });

    const error = expectFailure(
      await manageThread(ctx, {
        action: "edit",
        thread_id: BOT_THREAD,
        locked: true,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageThreads");
  });

  it("refuses to edit an archived thread unless the call unarchives it", async () => {
    const ctx = makeCtx();
    addThread(ctx, { id: ARCHIVED_THREAD, archived: true, locked: false });

    const error = expectFailure(
      await manageThread(ctx, {
        action: "edit",
        thread_id: ARCHIVED_THREAD,
        name: "renamed",
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/archived/);
    expect(error.remediation).toMatch(/archived: false/);
  });

  it("unarchives an unlocked thread with nothing but SendMessages", async () => {
    const ctx = makeCtx();
    const thread = addThread(ctx, {
      id: ARCHIVED_THREAD,
      archived: true,
      locked: false,
    });
    const edit = vi.spyOn(thread, "edit").mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "edit",
      thread_id: ARCHIVED_THREAD,
      archived: false,
    });
    expectPerformed(result, "thread.edit");
    expect(edit).toHaveBeenCalledWith(
      expect.objectContaining({ archived: false }),
    );
  });

  it("refuses invitable on a public thread", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await manageThread(ctx, {
        action: "edit",
        thread_id: THREAD,
        invitable: true,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/not private/);
  });

  it("validates auto_archive_duration against Discord's four values", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageThreads);

    const error = expectFailure(
      await manageThread(ctx, {
        action: "edit",
        thread_id: THREAD,
        auto_archive_duration: 90,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/60, 1440, 4320, 10080/);
  });

  it("refuses to join an archived thread", async () => {
    const ctx = makeCtx();
    addThread(ctx, { id: ARCHIVED_THREAD, archived: true, locked: false });

    const error = expectFailure(
      await manageThread(ctx, { action: "join", thread_id: ARCHIVED_THREAD }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/archived/);
  });

  it("needs SendMessagesInThreads to join a public thread", async () => {
    const ctx = makeCtx();
    const join = vi.spyOn(threadOf(ctx), "join");

    const error = expectFailure(
      await manageThread(ctx, { action: "join", thread_id: THREAD }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("SendMessagesInThreads");
    expect(join).not.toHaveBeenCalled();
  });

  it("joins once SendMessagesInThreads is granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.SendMessagesInThreads);
    const thread = threadOf(ctx);
    const join = vi.spyOn(thread, "join").mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "join",
      thread_id: THREAD,
    });
    const data = expectPerformed(result, "thread.join");
    expect(data.joined).toBe(true);
    expect(join).toHaveBeenCalledWith();
  });

  it("leaves without any permission and without an audit reason", async () => {
    const ctx = makeCtx();
    const thread = threadOf(ctx);
    const leave = vi.spyOn(thread, "leave").mockResolvedValue(thread);

    const result = await manageThread(ctx, {
      action: "leave",
      thread_id: THREAD,
      reason: "not audited",
    });
    const data = expectPerformed(result, "thread.leave");
    expect(data.left).toBe(true);
    // Discord writes no audit entry for thread membership, so the reason
    // must not be smuggled into the call as a second argument.
    expect(leave).toHaveBeenCalledWith();
  });

  it("requires user_id for add_member", async () => {
    const ctx = makeCtx();
    const error = expectFailure(
      await manageThread(ctx, { action: "add_member", thread_id: THREAD }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/user_id/);
  });

  it("needs SendMessagesInThreads to add a member to a public thread", async () => {
    const ctx = makeCtx();
    const add = vi.spyOn(threadOf(ctx).members, "add");

    const error = expectFailure(
      await manageThread(ctx, {
        action: "add_member",
        thread_id: THREAD,
        user_id: MEMBER_ID,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(add).not.toHaveBeenCalled();
  });

  it("adds a member once granted, with no audit reason", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.SendMessagesInThreads);
    const thread = threadOf(ctx);
    const add = vi.spyOn(thread.members, "add").mockResolvedValue(MEMBER_ID);

    const result = await manageThread(ctx, {
      action: "add_member",
      thread_id: THREAD,
      user_id: MEMBER_ID,
      reason: "not audited",
    });
    const data = expectPerformed(result, "thread.add_member");
    expect(data.added).toBe(true);
    expect(add).toHaveBeenCalledWith(MEMBER_ID);
  });

  it("needs ManageThreads to remove another user from somebody else's thread", async () => {
    const ctx = makeCtx();
    const remove = vi.spyOn(threadOf(ctx).members, "remove");

    const error = expectFailure(
      await manageThread(ctx, {
        action: "remove_member",
        thread_id: THREAD,
        user_id: MEMBER_ID,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ManageThreads");
    expect(remove).not.toHaveBeenCalled();
  });

  it("removes a member once ManageThreads is granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageThreads);
    const thread = threadOf(ctx);
    const remove = vi
      .spyOn(thread.members, "remove")
      .mockResolvedValue(MEMBER_ID);

    const result = await manageThread(ctx, {
      action: "remove_member",
      thread_id: THREAD,
      user_id: MEMBER_ID,
    });
    const data = expectPerformed(result, "thread.remove_member");
    expect(data.removed).toBe(true);
    expect(remove).toHaveBeenCalledWith(MEMBER_ID);
  });

  it("lets the thread's creator remove a member without ManageThreads", async () => {
    const ctx = makeCtx();
    const thread = addThread(ctx, { id: BOT_THREAD, ownerId: BOT_ID, type: ChannelType.GuildPrivateThread });
    const remove = vi
      .spyOn(thread.members, "remove")
      .mockResolvedValue(MEMBER_ID);

    const result = await manageThread(ctx, {
      action: "remove_member",
      thread_id: BOT_THREAD,
      user_id: MEMBER_ID,
    });
    expectPerformed(result, "thread.remove_member");
    expect(remove).toHaveBeenCalledWith(MEMBER_ID);
  });
});
