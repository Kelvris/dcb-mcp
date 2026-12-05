/**
 * Threads domain (plan §8.4) — one tool, all ten of its actions.
 *
 * Phase 6 shipped the reads (`list`, `list_archived`, `get_member`); Phase 7
 * widens this *same* `manage_thread` with the seven mutations the plan's
 * table names (`create`, `edit`, `delete`, `join`, `leave`, `add_member`,
 * `remove_member`) rather than adding a second tool — an agent that can find
 * a thread should not need a second tool id to change one. Every mutation
 * runs through `mutate()` (tools/context.ts), so plan §6's preflight, the
 * layer-4 limit checks and the `dry_run` → `would_perform` contract are
 * written once instead of seven times.
 *
 * Three Discord/discord.js facts shape these reads, and each one is answered
 * in the payload instead of being papered over:
 *
 * * **There is no `guild.threads`.** discord.js hangs threads off their
 *   parent (`channel.threads`) and off the guild's *channel* cache; the only
 *   guild-level REST call is `guild.channels.fetchActiveThreads()`. `list`
 *   therefore reads `guild.channels.cache` and never touches the network —
 *   the gateway keeps active threads current (THREAD_CREATE/UPDATE/DELETE and
 *   threadListSync), so a REST round-trip would buy nothing but latency.
 * * **Archived threads are per-parent-channel only.** Discord has no
 *   guild-wide archived endpoint (`/guilds/{id}/threads/active` exists;
 *   `/guilds/{id}/threads/archived/*` does not) — the archived routes are
 *   `GET /channels/{id}/threads/archived/{public|private}`. So `list_archived`
 *   *requires* `channel_id`. Asking for it without one gets `invalid_input`
 *   that says exactly this, rather than a silent empty list that reads as
 *   "nothing is archived".
 * * **Archived paging is on `archive_timestamp`, not a snowflake.** Discord's
 *   `before` for those routes is an ISO8601 timestamp. discord.js accepts a
 *   thread id instead by resolving it against its cache — and *drops the
 *   parameter entirely* when the id is not cached, so a cursor from before a
 *   restart would quietly re-fetch page one forever. {@link resolveArchivedBefore}
 *   converts it here, where a miss becomes an error that names the field to
 *   use instead (`archiveTimestamp`, which every returned thread carries).
 *   Same reason `private` passes `fetchAll: true`: discord.js' default routes
 *   to `/users/@me/threads/archived/private`, which only lists threads the
 *   *bot* joined, while the ManageThreads note this tool gives describes
 *   `/threads/archived/private` — every private archived thread.
 * * **`ThreadMember` exposes `thread`, not `threadId`, and `guildMember`, not
 *   `member`** (the latter is private). The mapping is here rather than
 *   guessed at by a caller.
 *
 * plan §8.4's `archived` flag for `list` is realised as the separate
 * `list_archived` action the same table already names — one action that
 * answers "active, from cache" and one that answers "archived, from Discord"
 * is a clearer contract than a boolean that silently changes which system is
 * being queried.
 *
 * ## What the mutation half keys on
 *
 * * **The creator is not a permission.** Discord lets a thread's creator
 *   rename, archive and unarchive their own thread without `ManageThreads`
 *   (threads.mdx, "Editing & Deleting Threads"), and lets an *unlocked*
 *   thread be unarchived with nothing but `Send Messages` (channel resource,
 *   "JSON Params (Thread)"). Neither rule is a permission flag, so both are
 *   decided from `thread.ownerId` inside `mutate()`'s `refinePermissions`
 *   hook — after layers 1–3, before the dry-run short-circuit, so a dry run
 *   reports the verdict a real call would. Demanding `ManageThreads` up front
 *   would refuse every edit a thread's own creator may make; checking nothing
 *   would let a rename leave the process before the permission layer ran.
 * * **`ManageThreads` subsumes `SendMessages`.** When a call needs either,
 *   only the stronger flag is demanded: requiring both would refuse a
 *   moderator who may rename a thread but holds no `SendMessages` grant in the
 *   parent, which Discord does not.
 * * **Thread-member changes carry no audit reason.** Discord writes no audit
 *   entry for them and `ThreadMemberManager.add/remove`'s `reason` parameter
 *   is deprecated ("Discord does not parse them"), so `join`, `leave`,
 *   `add_member` and `remove_member` ignore `reason` rather than sending a
 *   header the API drops. `create`, `edit` and `delete` all take it, through
 *   {@link auditReason}.
 */

import { ChannelType, PermissionFlagsBits } from "discord.js";
import type {
  Guild,
  GuildBasedChannel,
  ThreadAutoArchiveDuration,
  ThreadChannel,
  ThreadEditOptions,
} from "discord.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

import {
  checkAppliedTags,
  checkLimit,
  resolveChannel,
  resolveGuild,
  THREAD_ARCHIVE_MINUTES,
} from "../discord/guards.js";
import type { PreflightRequest } from "../discord/guards.js";
import { isWardenError } from "../discord/errors.js";
import type { WardenError } from "../discord/errors.js";
import {
  serializeBitField,
  serializeChannel,
  serializeMember,
} from "../discord/serializers/index.js";
import { fail } from "../shared/result.js";
import type { ToolResult } from "../shared/result.js";
import { compareSnowflakes, isSnowflake } from "../shared/ids.js";
import {
  DRY_RUN_FIELD,
  REASON_FIELD,
  attempt,
  auditReason,
  isCursor,
  mutate,
  optionalCursor,
  optionalId,
  parseCursorTime,
  readOk,
  requiredId,
  toCallToolResult,
} from "./context.js";
import type { ToolContext } from "./context.js";

/**
 * Newest first — ids embed their creation time, so this is real recency
 * ordering rather than cache iteration order. {@link compareSnowflakes} does
 * the length-first part: a plain lexicographic compare puts a 17-digit id
 * after a 19-digit one, which would order 2015's oldest threads as newest.
 */
function byNewest(a: { id: string }, b: { id: string }): number {
  return compareSnowflakes(b.id, a.id);
}

/**
 * Threads visible in this guild's channel cache.
 *
 * `AnyThreadChannel` rather than `ThreadChannel`-only is what
 * `isThread()` narrows to; threads and channels share one cache, which is
 * also why `manage_channel`'s list filters them out.
 */
function cachedThreads(guild: Guild): ThreadChannel[] {
  const out: ThreadChannel[] = [];
  for (const channel of guild.channels.cache.values()) {
    if (channel.isThread()) out.push(channel);
  }
  return out;
}

/**
 * Which half of Discord's archived endpoints to call.
 *
 * `public` covers news *and* public threads (both live under
 * `/threads/archived/public`); `private` is its own endpoint and needs
 * ManageThreads in the parent.
 */
function isPrivate(thread: ThreadChannel): boolean {
  return thread.type === ChannelType.GuildPrivateThread;
}

// ---------------------------------------------------------------------------
// the action table — one definition shared by the dispatcher and the schema
// ---------------------------------------------------------------------------

const THREAD_READ_ACTIONS = ["list", "list_archived", "get_member"] as const;
const THREAD_MUTATION_ACTIONS = [
  "create",
  "edit",
  "delete",
  "join",
  "leave",
  "add_member",
  "remove_member",
] as const;

/**
 * Every action `manage_thread` answers, reads first.
 *
 * A single tuple rather than two enums that a third place has to keep in
 * step: this array *is* the zod enum in `registerThreadTools`, so the schema
 * an agent sees, the dispatcher's type and the `readOnlyHint` annotation can
 * only ever disagree if someone edits this list — which is exactly the edit
 * the registration test would then fail on.
 */
const THREAD_ACTIONS = [
  ...THREAD_READ_ACTIONS,
  ...THREAD_MUTATION_ACTIONS,
] as const;

type ThreadAction = (typeof THREAD_ACTIONS)[number];
type ThreadReadAction = (typeof THREAD_READ_ACTIONS)[number];
type ThreadMutation = (typeof THREAD_MUTATION_ACTIONS)[number];

/**
 * Is `action` one of the three reads?
 *
 * A type predicate rather than a `Set`: the mutation branch below needs
 * TypeScript to know the *reads* have been excluded before it forwards the
 * arguments, and `Set#has` narrows nothing.
 */
function isReadAction(action: ThreadAction): action is ThreadReadAction {
  return (THREAD_READ_ACTIONS as readonly ThreadAction[]).includes(action);
}

/**
 * Are the *arguments* a mutation?
 *
 * A predicate on the object rather than on `args.action` alone, because the
 * dispatcher forwards `args` to functions that only accept mutation actions —
 * narrowing the property alone would leave the rest of the object typed as it
 * was, and that call would not compile.
 */
function isMutation(
  args: ThreadArgs,
): args is ThreadArgs & { action: ThreadMutation } {
  return !isReadAction(args.action);
}

/**
 * The flat argument object every action shares.
 *
 * The MCP schema is one object (one tool, one shape), so fields that only
 * one action uses — `name` for `create`, `archived` for `edit`, `user_id` for
 * `get_member` — are optional here and required *by the action* inside the
 * tool, where the failure can say which action wanted them. A discriminated
 * union of per-action interfaces would type this better and read worse at
 * every call site, and the registration callback hands us one flat object
 * either way.
 */
interface ThreadArgs {
  action: ThreadAction;
  guild_id?: string;
  channel_id?: string;
  thread_id?: string;
  user_id?: string;
  type?: "public" | "private";
  before?: string;
  limit?: number;
  name?: string;
  message?: string;
  applied_tags?: string[];
  from_message_id?: string;
  auto_archive_duration?: number;
  rate_limit_per_user?: number;
  invitable?: boolean;
  archived?: boolean;
  locked?: boolean;
  reason?: string;
  dry_run?: boolean;
}

export async function manageThread(
  ctx: ToolContext,
  args: ThreadArgs,
): Promise<ToolResult> {
  // The mutation half resolves everything it needs inside `mutate()`'s own
  // preflight, so it branches *before* the read half's `resolveGuild` —
  // running that first would resolve the guild twice for a write.
  if (isMutation(args)) return manageThreadMutation(ctx, args);

  const guild = resolveGuild(
    ctx.discord,
    args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
  );
  if (isWardenError(guild)) return guild;

  if (args.action === "list") {
    const limit = args.limit ?? 50;
    const all = cachedThreads(guild);
    const matching = all
      .filter((thread) => !thread.archived)
      .filter(
        (thread) =>
          args.channel_id === undefined || thread.parentId === args.channel_id,
      )
      .filter((thread) => {
        if (args.type === undefined) return true;
        // Mirrors Discord's own public/private split: private threads are a
        // distinct channel type, everything else is publicly readable.
        return args.type === "private" ? isPrivate(thread) : !isPrivate(thread);
      })
      .sort(byNewest);
    const threads = matching
      .slice(0, limit)
      // Serialize *before* `readOk`: a live ThreadChannel carries `guild`,
      // `client` and a parent back-reference, and `scrubData` walks whatever
      // it is handed. Handing it a serializer output is the difference
      // between scrubbing a name and traversing the whole object graph.
      .map((thread) => serializeChannel(thread));

    const notes: string[] = [];
    const archivedCount = all.filter((thread) => thread.archived).length;
    if (archivedCount > 0) {
      notes.push(
        `${archivedCount} archived thread(s) are excluded from this cache-based list — action 'list_archived' reads them from Discord, one parent channel at a time.`,
      );
    }
    // Gated on truncation, not on a full page: a cache holding exactly
    // `limit` threads has no rest to see, and saying so would send an agent
    // narrowing filters for nothing.
    if (matching.length > threads.length) {
      notes.push(
        "This page is full and this cache list has no cursor: raise `limit` (max 100), or narrow with `channel_id`/`type`, to see the rest.",
      );
    }
    return readOk(
      "thread.list",
      { threads, count: threads.length, limit, fromCache: true },
      notes,
    );
  }

  if (args.action === "list_archived") {
    // No parent channel, no endpoint — see the file header.
    if (args.channel_id === undefined) {
      return fail({
        error: "invalid_input",
        message:
          "manage_thread 'list_archived' needs a channel_id — Discord only exposes archived threads per parent channel.",
        remediation:
          "Pass channel_id (the text/forum/announcement channel the threads belonged to). Discord has no guild-wide archived-thread endpoint; to sweep a whole server, call this once per channel — manage_channel's 'list' gives you the ids.",
      });
    }

    const parent = resolveChannel(guild, args.channel_id);
    if (isWardenError(parent)) return parent;
    const parentWithThreads = requireThreadParent(
      parent,
      args.channel_id,
      "list_archived",
    );
    if (isWardenError(parentWithThreads)) return parentWithThreads;

    const limit = args.limit ?? 50;
    const type = args.type ?? "public";

    const before =
      args.before === undefined
        ? undefined
        : resolveArchivedBefore(args.before, parentWithThreads, guild);
    if (isWardenError(before)) return before;

    const fetched = await attempt(() =>
      parentWithThreads.threads.fetchArchived({
        type,
        limit,
        // See the file header: discord.js' default (`fetchAll: false`) routes
        // `private` to `/users/@me/threads/archived/private` — only threads
        // the *bot* joined — while the ManageThreads note below describes
        // `/threads/archived/private`, which is every private thread.
        // It also decides *which* `before` shape discord.js forwards, so the
        // cursor has already been resolved to an ISO timestamp above and is
        // passed in the one form no branch of its logic can drop.
        ...(type === "private" ? { fetchAll: true } : {}),
        ...(before !== undefined ? { before } : {}),
      }),
    );
    if (isWardenError(fetched)) return fail(fetched);

    // Discord pages these routes by `archive_timestamp` descending, and that
    // order *is* the paging contract: the note below hands the agent the last
    // element's `archiveTimestamp` as the next cursor. Re-sorting by id (as
    // `list` does) would make the last element the oldest-*created* thread,
    // whose archive time is not the page minimum — following that cursor
    // would re-fetch threads this page already returned.
    const page = [...fetched.threads.values()]
      .sort((a, b) => (b.archiveTimestamp ?? 0) - (a.archiveTimestamp ?? 0))
      .slice(0, limit);
    const threads = page
      // Same reason as `list`: the fetched threads are live objects.
      .map((thread) => serializeChannel(thread));

    // The cursor for the page after this one — the oldest archive time on
    // this page (the last element, now that the order is archive-desc), or
    // null on an empty page. Millisecond precision because discord.js'
    // `archiveTimestamp` is a parsed ms value — and the wire sees ms anyway:
    // `fetchArchived` re-encodes any non-snowflake `before` to milliseconds
    // (see `resolveArchivedBefore`), so a fuller-precision timestamp from an
    // earlier page is truncated at that boundary, not here.
    const lastArchivedAt = page.at(-1)?.archiveTimestamp ?? null;
    const nextBefore =
      lastArchivedAt === null ? null : new Date(lastArchivedAt).toISOString();

    const notes: string[] = [];
    if (fetched.hasMore) {
      notes.push(
        "There are more archived threads: pass `before` with `nextBefore` (this page's oldest archiveTimestamp) to page further back.",
      );
    }
    if (type === "private") {
      notes.push(
        "Private archived threads need ManageThreads in the parent channel — an empty result there usually means Warden lacks that permission rather than that nothing exists.",
      );
    }
    return readOk(
      "thread.list_archived",
      {
        threads,
        count: threads.length,
        limit,
        type,
        parentId: parentWithThreads.id,
        before: before ?? null,
        nextBefore,
      },
      notes,
    );
  }

  // action === "get_member"
  //
  // Hoisted into `const`s *before* the guard: TypeScript does not carry a
  // property narrowing (`args.user_id === undefined` → `string`) into a
  // closure, and the fetch below runs inside `attempt()`'s callback. A local
  // is narrowed for good, so `member:` below sees `string`, not
  // `string | undefined`.
  const threadId = args.thread_id;
  const userId = args.user_id;
  if (threadId === undefined || userId === undefined) {
    return fail({
      error: "invalid_input",
      message:
        "manage_thread with action 'get_member' needs both thread_id and user_id.",
      remediation:
        "Pass thread_id (the thread to inspect) and user_id (the member to look up).",
    });
  }

  const channel = resolveChannel(guild, threadId);
  if (isWardenError(channel)) return channel;
  const thread = asThread(channel, threadId, "get_member");
  if (isWardenError(thread)) return thread;

  // `force: true` because thread membership churns (people join and leave,
  // threads archive) and a stale cache entry here would report someone as
  // present after they left. A user who is not in the thread comes back as a
  // 404, which `attempt()` maps to the uniform not_found.
  const fetched = await attempt(() =>
    thread.members.fetch({
      member: userId,
      withMember: true,
      force: true,
    }),
  );
  if (isWardenError(fetched)) return fail(fetched);

  return readOk("thread.get_member", {
    threadId: fetched.thread.id,
    // `ThreadMember#id` is the *user's* id, which is what the caller passed.
    userId: fetched.id,
    joinedAt:
      fetched.joinedTimestamp !== null
        ? new Date(fetched.joinedTimestamp).toISOString()
        : null,
    // `ThreadMemberFlagsBitField` → names; there is no `mute` on a
    // ThreadMember (that is a *voice* state, reported by `get_member`).
    flags: serializeBitField(fetched.flags),
    // Present because `withMember: true` was requested; still typed
    // defensively — a partial thread member arrives without it.
    member: fetched.guildMember ? serializeMember(fetched.guildMember) : null,
  });
}

// ---------------------------------------------------------------------------
// mutations (Phase 7)
// ---------------------------------------------------------------------------

/**
 * The `PreflightRequest` every thread mutation starts from.
 *
 * `channelPermissions` is always `[]`: which flags a thread mutation needs
 * depends on facts only the resolved channel and thread carry — is the parent
 * a forum? did Warden create this thread? is it locked? — so the set is
 * chosen in `refinePermissions` and re-checked by a second `preflight()`
 * (see `MutationSpec.refinePermissions`).
 *
 * `targetMember`/`targetRole` are `null` on purpose, and that is a decision
 * rather than an omission: joining, leaving and thread membership are not
 * moderation actions against the member. Plan §6's hierarchy layer is about
 * kick/ban/timeout/roles, where Discord itself refuses a target above the
 * caller's top role — nothing of the kind applies to "is this user in this
 * thread", and claiming a protected target here would be a rule with no
 * citation behind it.
 */
function threadRequest(
  ctx: ToolContext,
  args: ThreadArgs,
  channelId: string,
): PreflightRequest {
  return {
    tool: "manage_thread",
    guildId: args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
    channelId,
    channelPermissions: [],
    targetMember: null,
    targetRole: null,
    action: `${args.action} a thread`,
  };
}

/**
 * Layer 4 for `create`/`edit` — the limits Discord states as numbers.
 *
 * Runs from `mutate`'s `validate` hook, so it happens after the permission
 * layer (an agent missing `ManageThreads` hears that first) and before the
 * dry-run short-circuit (a dry run validates what a real call would).
 * `auto_archive_duration` is checked against {@link THREAD_ARCHIVE_MINUTES}
 * rather than a range: Discord accepts four values, not every minute between
 * 60 and 10080 — and the membership check is what makes the
 * `ThreadAutoArchiveDuration` cast in `execute` a restated fact.
 */
function checkThreadLimits(args: ThreadArgs): WardenError | null {
  if (args.name !== undefined) {
    const nameError = checkLimit({
      name: "name",
      value: args.name.trim().length,
      min: 1,
      max: 100,
    });
    if (nameError) return nameError;
  }
  if (args.auto_archive_duration !== undefined) {
    const archiveError = checkLimit({
      name: "auto_archive_duration",
      value: args.auto_archive_duration,
      allowed: THREAD_ARCHIVE_MINUTES,
      unit: "minutes",
    });
    if (archiveError) return archiveError;
  }
  if (args.rate_limit_per_user !== undefined) {
    const slowmodeError = checkLimit({
      name: "rate_limit_per_user",
      value: args.rate_limit_per_user,
      min: 0,
      max: 21_600,
      unit: "seconds",
    });
    if (slowmodeError) return slowmodeError;
  }
  if (args.applied_tags !== undefined) {
    const tagsError = checkLimit({
      name: "applied_tags",
      value: args.applied_tags.length,
      min: 0,
      max: 5,
    });
    if (tagsError) return tagsError;
  }
  return null;
}

/** Did Warden create this thread? The fact the edit rules branch on. */
function isThreadCreator(ctx: ToolContext, thread: ThreadChannel): boolean {
  return thread.ownerId === ctx.discord.client.user?.id;
}

/** Dispatch — seven actions, each with its own preflight shape. */
async function manageThreadMutation(
  ctx: ToolContext,
  args: ThreadArgs & { action: ThreadMutation },
): Promise<ToolResult> {
  switch (args.action) {
    case "create":
      return createThread(ctx, args);
    case "edit":
      return editThread(ctx, args);
    case "delete":
      return deleteThread(ctx, args);
    case "join":
    case "leave":
      return changeOwnThread(ctx, args, args.action);
    case "add_member":
    case "remove_member":
      return changeOtherMember(ctx, args, args.action);
  }
}

/**
 * `manage_thread create` — a standalone thread, one from a message, or a
 * forum/media post (plan §8.4's three shapes).
 *
 * The permission is decided from the *parent* channel's kind, because that
 * is what Discord keys on: forum and media channels gate their posts on
 * `SendMessages` (threads.mdx: "creating a thread in a thread-only channel
 * only requires the SEND_MESSAGES permission"), while text and announcement
 * channels gate theirs on `CreatePublicThreads`/`CreatePrivateThreads` — for
 * a thread started *from a message* as well as a standalone one, which is
 * why `from_message_id` does not change the flag.
 */
async function createThread(
  ctx: ToolContext,
  args: ThreadArgs,
): Promise<ToolResult> {
  const channelId = args.channel_id;
  // Hoisted into `const`s before the guard: TypeScript does not carry a
  // property narrowing into the closures `mutate` runs, and a local is
  // narrowed for good (the same trick `get_member` uses above).
  const name = args.name;
  const message = args.message;

  // Shape checks that need no Discord fact run before the preflight: an
  // agent that named nothing should not first be told about permissions.
  if (channelId === undefined) {
    return fail({
      error: "invalid_input",
      message:
        "manage_thread 'create' needs a channel_id — the channel the thread starts in.",
      remediation:
        "Pass channel_id (manage_channel's 'list' shows the channels a thread can start in).",
      details: { action: "create" },
    });
  }
  if (name === undefined || name.trim().length === 0) {
    return fail({
      error: "invalid_input",
      message: "manage_thread 'create' needs a name for the new thread.",
      remediation: "Pass name (1-100 characters).",
      details: { action: "create", channel_id: channelId },
    });
  }

  return mutate(ctx, {
    tool: "manage_thread",
    performed: "thread.create",
    request: threadRequest(ctx, args, channelId),
    refinePermissions: async (pass) => {
      const parent = requireThreadParent(pass.channel, channelId, "create");
      if (isWardenError(parent)) return parent;

      if (
        parent.type === ChannelType.GuildForum ||
        parent.type === ChannelType.GuildMedia
      ) {
        // A forum post *is* a thread whose starter message is posted into it,
        // so everything that only makes sense for a text channel is refused
        // here rather than silently dropped by discord.js.
        if (args.type === "private") {
          return fail({
            error: "invalid_input",
            message: `Channel ${channelId} is a forum/media channel — Discord has no private posts.`,
            remediation: "Drop `type`; forum and media threads are always public.",
            details: { channel_id: channelId },
          });
        }
        if (args.from_message_id !== undefined) {
          return fail({
            error: "invalid_input",
            message: `Channel ${channelId} is a forum/media channel — its threads are posts, not replies to a message.`,
            remediation:
              "Drop `from_message_id` and pass `message` (the post's starter text) instead.",
            details: { channel_id: channelId },
          });
        }
        if (message === undefined || message.trim().length === 0) {
          return fail({
            error: "invalid_input",
            message: `A post in ${channelId} needs a starter message.`,
            remediation:
              "Pass `message` — the text of the post's first message (Discord rejects a forum thread without one).",
            details: { channel_id: channelId },
          });
        }
        // Layer 4d runs here rather than in `validate` because it needs the
        // forum's own tag list, which only the resolved channel has.
        const tagsError = checkAppliedTags(
          args.applied_tags ?? [],
          parent.availableTags,
          parent.name ?? "this channel",
        );
        if (tagsError) return tagsError;
        return [PermissionFlagsBits.SendMessages];
      }

      if (args.applied_tags?.length) {
        return fail({
          error: "invalid_input",
          message: `applied_tags only applies to forum and media channels; ${channelId} is neither.`,
          remediation:
            "Drop applied_tags (or pass the forum's channel_id — manage_channel's 'list' shows which channels are forums).",
          details: { channel_id: channelId },
        });
      }
      if (message !== undefined) {
        return fail({
          error: "invalid_input",
          message: `message only applies to forum and media posts; ${channelId} takes a plain thread.`,
          remediation:
            "Drop `message` — a text-channel thread carries no starter message, so send it with send_message after 'create'.",
          details: { channel_id: channelId },
        });
      }
      if (parent.type === ChannelType.GuildAnnouncement) {
        // An announcement channel's threads follow its announcements: Discord
        // only offers "start thread from message" there, and discord.js drops
        // any `type` when a start message is present (GuildTextThreadManager).
        if (args.from_message_id === undefined) {
          return fail({
            error: "invalid_input",
            message: `Channel ${channelId} is an announcement channel — its threads can only be started from one of its messages.`,
            remediation:
              "Pass from_message_id (a message in that channel) — an announcement thread has no standalone form.",
            details: { channel_id: channelId },
          });
        }
        if (args.type === "private") {
          return fail({
            error: "invalid_input",
            message: `Channel ${channelId} is an announcement channel — its threads are announcement threads, never private ones.`,
            remediation: "Drop `type`.",
            details: { channel_id: channelId },
          });
        }
        return [PermissionFlagsBits.CreatePublicThreads];
      }
      // No fourth branch: discord.js gives `.threads` to exactly two
      // abstract bases — `ThreadOnlyChannel` (forum, media) and
      // `BaseGuildTextChannel` (text, announcement) — so the two returns
      // above have narrowed `parent` to a text channel, which is the only
      // place `CreatePublicThreads`/`CreatePrivateThreads` apply.
      return args.type === "private"
        ? [PermissionFlagsBits.CreatePrivateThreads]
        : [PermissionFlagsBits.CreatePublicThreads];
    },
    params: {
      channel_id: channelId,
      name,
      type: args.type ?? "public",
      from_message_id: args.from_message_id ?? null,
      auto_archive_duration: args.auto_archive_duration ?? null,
      rate_limit_per_user: args.rate_limit_per_user ?? null,
      invitable: args.invitable ?? null,
      message: message ?? null,
      applied_tags: args.applied_tags ?? [],
      reason: args.reason ?? null,
    },
    dryRun: args.dry_run,
    validate: () => checkThreadLimits(args),
    execute: async (pass) => {
      const parent = requireThreadParent(pass.channel, channelId, "create");
      if (isWardenError(parent)) return parent;
      const common = {
        name,
        ...(args.auto_archive_duration !== undefined
          ? {
              autoArchiveDuration:
                args.auto_archive_duration as ThreadAutoArchiveDuration,
            }
          : {}),
        ...(args.rate_limit_per_user !== undefined
          ? { rateLimitPerUser: args.rate_limit_per_user }
          : {}),
        reason: auditReason("manage_thread", args.reason),
      };

      if (
        parent.type === ChannelType.GuildForum ||
        parent.type === ChannelType.GuildMedia
      ) {
        if (message === undefined) {
          // Unreachable — `refinePermissions` refuses a post without one —
          // kept so the narrowing is a check rather than a cast.
          return fail({
            error: "invalid_input",
            message: `A post in ${channelId} needs a starter message.`,
            remediation: "Pass `message` — the text of the post's first message.",
            details: { channel_id: channelId },
          });
        }
        const created = await attempt(() =>
          parent.threads.create({
            ...common,
            message: { content: message },
            // Discord treats a post's tags as part of the starter message,
            // and discord.js only forwards `appliedTags` when it is set —
            // dropping it here would silently create an untagged post that
            // still passed `checkAppliedTags`.
            appliedTags: args.applied_tags ?? [],
          }),
        );
        if (isWardenError(created)) return fail(created);
        return readOk("thread.create", { thread: serializeChannel(created) });
      }

      if (parent.type === ChannelType.GuildAnnouncement) {
        const created = await attempt(() =>
          parent.threads.create({
            ...common,
            startMessage: args.from_message_id,
          }),
        );
        if (isWardenError(created)) return fail(created);
        return readOk("thread.create", { thread: serializeChannel(created) });
      }

      // Text channel — the exhaustive case (see the note in `refinePermissions`
      // above): forum, media and announcement have already returned.
      const created = await attempt(() =>
        parent.threads.create({
          ...common,
          type:
            args.type === "private"
              ? ChannelType.PrivateThread
              : ChannelType.PublicThread,
          ...(args.from_message_id !== undefined
            ? { startMessage: args.from_message_id }
            : {}),
          ...(args.invitable !== undefined ? { invitable: args.invitable } : {}),
        }),
      );
      if (isWardenError(created)) return fail(created);
      return readOk("thread.create", { thread: serializeChannel(created) });
    },
  });
}

/**
 * `manage_thread edit` — rename, archive, unarchive, lock, slowmode,
 * `invitable`.
 *
 * The permission set is a decision, not a constant, and the three rules it
 * encodes are Discord's own (threads.mdx, "Editing & Deleting Threads",
 * plus the channel resource's "JSON Params (Thread)"):
 *
 * * `name`, `auto_archive_duration` and `invitable` → `ManageThreads` **or**
 *   the thread's creator;
 * * `rate_limit_per_user` and `locked` → `ManageThreads`, with **no** creator
 *   exception;
 * * `archived: false` ending in an unlocked thread → membership (checked as
 *   `SendMessages`, the flag the channel resource names); anything else about
 *   `archived` follows the creator rule.
 *
 * `ManageThreads` is returned *alone* whenever it satisfies any part of the
 * request: demanding `SendMessages` as well would refuse a moderator who
 * holds one without the other, which Discord does not.
 */
async function editThread(
  ctx: ToolContext,
  args: ThreadArgs,
): Promise<ToolResult> {
  const threadId = args.thread_id;
  const name = args.name;
  const hasEdits =
    name !== undefined ||
    args.archived !== undefined ||
    args.auto_archive_duration !== undefined ||
    args.rate_limit_per_user !== undefined ||
    args.locked !== undefined ||
    args.invitable !== undefined;

  if (threadId === undefined) {
    return fail({
      error: "invalid_input",
      message: "manage_thread 'edit' needs a thread_id — the thread to change.",
      remediation:
        "Pass thread_id (manage_thread's 'list' shows threads, newest first).",
      details: { action: "edit" },
    });
  }
  if (!hasEdits) {
    return fail({
      error: "invalid_input",
      message: "manage_thread 'edit' needs something to change.",
      remediation:
        "Pass at least one of name, archived, auto_archive_duration, rate_limit_per_user, locked or invitable.",
      details: { thread_id: threadId },
    });
  }

  return mutate(ctx, {
    tool: "manage_thread",
    performed: "thread.edit",
    request: threadRequest(ctx, args, threadId),
    refinePermissions: async (pass) => {
      const thread = asThread(pass.channel, threadId, "edit");
      if (isWardenError(thread)) return thread;

      // Discord only lets a thread's properties be modified while it is
      // active ("Requires the thread to have `archived` set to `false` or be
      // set to `false` in the request"), so a rename of an archived thread
      // would 400 no matter which flags Warden holds. Said here, the fix is
      // one field.
      if (thread.archived === true && args.archived !== false) {
        return fail({
          error: "invalid_input",
          message: `Thread ${threadId} is archived, and Discord only accepts a change to an active thread.`,
          remediation:
            "Add `archived: false` to this call — it unarchives the thread as part of the edit — or split it into two calls starting with that one.",
          details: { thread_id: threadId },
        });
      }

      if (
        args.invitable !== undefined &&
        thread.type !== ChannelType.GuildPrivateThread
      ) {
        return fail({
          error: "invalid_input",
          message: `Thread ${threadId} is not private, and Discord only sets \`invitable\` on private threads.`,
          remediation: "Drop `invitable` — it applies to private threads only.",
          details: { thread_id: threadId, threadType: thread.type },
        });
      }

      const creator = isThreadCreator(ctx, thread);
      // The fields Discord lets a thread's creator set without ManageThreads
      // (name, archived, auto_archive_duration — `invitable` sits with them
      // as another property of the creator's own thread), versus the two that
      // never get the creator exception.
      const creatorFields =
        name !== undefined ||
        args.auto_archive_duration !== undefined ||
        args.invitable !== undefined;
      const moderatorFields =
        args.rate_limit_per_user !== undefined || args.locked !== undefined;
      // The one edit Discord gates on membership instead: `archived: false`
      // with the thread ending up unlocked ("only the SEND_MESSAGES
      // permission is required"). `thread.locked` is `null` only for a
      // partial payload, and `null` deliberately does not count as unlocked.
      const unarchive =
        args.archived === false && (args.locked ?? thread.locked) === false;

      if (moderatorFields || (creatorFields && !creator)) {
        return [PermissionFlagsBits.ManageThreads];
      }
      if (args.archived !== undefined) {
        if (!unarchive && !creator) return [PermissionFlagsBits.ManageThreads];
        if (unarchive && !creator) return [PermissionFlagsBits.SendMessages];
      }
      return [];
    },
    params: {
      thread_id: threadId,
      name: name ?? null,
      archived: args.archived ?? null,
      auto_archive_duration: args.auto_archive_duration ?? null,
      rate_limit_per_user: args.rate_limit_per_user ?? null,
      locked: args.locked ?? null,
      invitable: args.invitable ?? null,
      reason: args.reason ?? null,
    },
    dryRun: args.dry_run,
    validate: () => checkThreadLimits(args),
    execute: async (pass) => {
      const thread = asThread(pass.channel, threadId, "edit");
      if (isWardenError(thread)) return thread;
      const payload: ThreadEditOptions = {
        ...(name !== undefined ? { name } : {}),
        ...(args.archived !== undefined ? { archived: args.archived } : {}),
        ...(args.auto_archive_duration !== undefined
          ? {
              autoArchiveDuration:
                args.auto_archive_duration as ThreadAutoArchiveDuration,
            }
          : {}),
        ...(args.rate_limit_per_user !== undefined
          ? { rateLimitPerUser: args.rate_limit_per_user }
          : {}),
        ...(args.locked !== undefined ? { locked: args.locked } : {}),
        ...(args.invitable !== undefined ? { invitable: args.invitable } : {}),
        reason: auditReason("manage_thread", args.reason),
      };
      const edited = await attempt(() => thread.edit(payload));
      if (isWardenError(edited)) return fail(edited);
      return readOk("thread.edit", { thread: serializeChannel(edited) });
    },
  });
}

/** `manage_thread delete` — Discord documents no creator exception here. */
async function deleteThread(
  ctx: ToolContext,
  args: ThreadArgs,
): Promise<ToolResult> {
  const threadId = args.thread_id;
  if (threadId === undefined) {
    return fail({
      error: "invalid_input",
      message: "manage_thread 'delete' needs a thread_id — the thread to remove.",
      remediation:
        "Pass thread_id (manage_thread's 'list' shows threads, newest first).",
      details: { action: "delete" },
    });
  }

  return mutate(ctx, {
    tool: "manage_thread",
    performed: "thread.delete",
    request: threadRequest(ctx, args, threadId),
    refinePermissions: async (pass) => {
      // Resolved only to prove the id *is* a thread: `channelId` is the
      // thread itself, so a text channel here would otherwise sail through
      // the permission layer and fail at Discord as a wrong-channel-type
      // error instead of as "this id is not a thread".
      const thread = asThread(pass.channel, threadId, "delete");
      if (isWardenError(thread)) return thread;
      return [PermissionFlagsBits.ManageThreads];
    },
    params: { thread_id: threadId, reason: args.reason ?? null },
    dryRun: args.dry_run,
    execute: async (pass) => {
      const thread = asThread(pass.channel, threadId, "delete");
      if (isWardenError(thread)) return thread;
      // `ThreadChannel.delete` takes the reason directly and forwards it to
      // the route, so the audit header lands without a raw-REST detour.
      const deleted = await attempt(() =>
        thread.delete(auditReason("manage_thread", args.reason)),
      );
      if (isWardenError(deleted)) return fail(deleted);
      return readOk("thread.delete", { thread_id: threadId, deleted: true });
    },
  });
}

/**
 * `manage_thread join` / `leave` — the two membership actions that name no
 * member.
 *
 * * `leave` needs nothing: leaving is always allowed. An archived-thread gate
 *   is added because Discord's leave endpoint returns an error when the
 *   thread is archived (the official docs require the thread to be active for
 *   membership changes).
 * * `join` on a private thread needs `ManageThreads` (a private thread is
 *   invite-or-moderator, and this tool has no invite to offer); on a public
 *   one it needs `SendMessagesInThreads`, the flag threads.mdx names for
 *   taking part — `SendMessages` "has no effect in threads".
 *
 * `join` also requires an *active* thread: threads.mdx says users "cannot …
 * join archived threads". `leave` is gated the same way — Discord rejects a
 * leave on an archived thread.
 *
 * Split from {@link changeOtherMember} because the two guard different
 * arguments: `user_id` is required there and meaningless here, and an
 * *unconditional* `const` guard is what makes `string` stick inside the
 * closures `mutate` runs (a conditional one leaves `string | undefined`).
 */
async function changeOwnThread(
  ctx: ToolContext,
  args: ThreadArgs,
  action: "join" | "leave",
): Promise<ToolResult> {
  const threadId = args.thread_id;
  if (threadId === undefined) {
    return fail({
      error: "invalid_input",
      message: `manage_thread '${action}' needs a thread_id — the thread to ${action === "leave" ? "leave" : "join"}.`,
      remediation:
        "Pass thread_id (manage_thread's 'list' shows threads, newest first).",
      details: { action },
    });
  }

  return mutate(ctx, {
    tool: "manage_thread",
    performed: `thread.${action}`,
    request: threadRequest(ctx, args, threadId),
    refinePermissions: async (pass) => {
      const thread = asThread(pass.channel, threadId, action);
      if (isWardenError(thread)) return thread;
      if (thread.archived) {
        return fail({
          error: "invalid_input",
          message: `Thread ${threadId} is archived, and Discord does not let members ${action === "join" ? "join" : "leave"} one.`,
          remediation:
            "Unarchive it first — manage_thread with action 'edit', thread_id and archived: false — then retry.",
          details: { thread_id: threadId },
        });
      }
      if (action === "leave") return [];
      return thread.type === ChannelType.GuildPrivateThread
        ? [PermissionFlagsBits.ManageThreads]
        : [PermissionFlagsBits.SendMessagesInThreads];
    },
    params: { thread_id: threadId },
    dryRun: args.dry_run,
    execute: async (pass) => {
      const thread = asThread(pass.channel, threadId, action);
      if (isWardenError(thread)) return thread;
      // No audit reason on either action: Discord writes no audit entry for
      // thread membership, and `ThreadMemberManager`'s `reason` parameter is
      // deprecated ("Discord does not parse them"), so passing one would be a
      // header the API drops (plan §4).
      if (action === "leave") {
        const left = await attempt(() => thread.leave());
        if (isWardenError(left)) return fail(left);
        return readOk("thread.leave", { thread_id: threadId, left: true });
      }
      const joined = await attempt(() => thread.join());
      if (isWardenError(joined)) return fail(joined);
      return readOk("thread.join", { thread_id: threadId, joined: true });
    },
  });
}

/**
 * `manage_thread add_member` / `remove_member` — the two that name a member.
 *
 * * `add_member` follows `join`'s rules: `ManageThreads` for a private
 *   thread, `SendMessagesInThreads` for a public one, and an active thread
 *   (threads.mdx: users "cannot … join archived threads" — adding somebody
 *   else is the same membership change).
 * * `remove_member` needs `ManageThreads` unless Warden created the **private**
 *   thread (the creator exception Discord documents applies to private threads
 *   only). It also requires an active thread: Discord rejects a removal from
 *   an archived thread.
 *
 * `user_id` is guarded unconditionally at the top — before the preflight, so
 * a dry run reports a missing one too — and hoisted into a `const`, which is
 * what keeps `string` inside `mutate`'s closures.
 */
async function changeOtherMember(
  ctx: ToolContext,
  args: ThreadArgs,
  action: "add_member" | "remove_member",
): Promise<ToolResult> {
  const threadId = args.thread_id;
  const userId = args.user_id;

  if (threadId === undefined) {
    return fail({
      error: "invalid_input",
      message: `manage_thread '${action}' needs a thread_id — the thread to work in.`,
      remediation:
        "Pass thread_id (manage_thread's 'list' shows threads, newest first).",
      details: { action },
    });
  }
  if (userId === undefined) {
    return fail({
      error: "invalid_input",
      message: `manage_thread '${action}' needs both thread_id and user_id.`,
      remediation:
        "Pass thread_id (the thread) and user_id (the member to add or remove).",
      details: { action, thread_id: threadId },
    });
  }

  return mutate(ctx, {
    tool: "manage_thread",
    performed: `thread.${action}`,
    request: threadRequest(ctx, args, threadId),
    refinePermissions: async (pass) => {
      const thread = asThread(pass.channel, threadId, action);
      if (isWardenError(thread)) return thread;
      if (action === "add_member") {
        if (thread.archived) {
          return fail({
            error: "invalid_input",
            message: `Thread ${threadId} is archived, and Discord does not let members join one.`,
            remediation:
              "Unarchive it first — manage_thread with action 'edit', thread_id and archived: false — then retry.",
            details: { thread_id: threadId },
          });
        }
        return thread.type === ChannelType.GuildPrivateThread
          ? [PermissionFlagsBits.ManageThreads]
          : [PermissionFlagsBits.SendMessagesInThreads];
      }
      // remove_member
      if (thread.archived) {
        return fail({
          error: "invalid_input",
          message: `Thread ${threadId} is archived, and Discord does not let members be removed from one.`,
          remediation:
            "Unarchive it first — manage_thread with action 'edit', thread_id and archived: false — then retry.",
          details: { thread_id: threadId },
        });
      }
      // Creator exception applies only to private threads (Discord's documented
      // "thread owner" rule — the creator of a public thread cannot remove
      // members without ManageThreads).
      return thread.type === ChannelType.GuildPrivateThread &&
        isThreadCreator(ctx, thread)
        ? []
        : [PermissionFlagsBits.ManageThreads];
    },
    params: { thread_id: threadId, user_id: userId },
    dryRun: args.dry_run,
    execute: async (pass) => {
      const thread = asThread(pass.channel, threadId, action);
      if (isWardenError(thread)) return thread;
      // No audit reason — see `changeOwnThread`.
      if (action === "add_member") {
        const added = await attempt(() => thread.members.add(userId));
        if (isWardenError(added)) return fail(added);
        return readOk("thread.add_member", {
          thread_id: threadId,
          user_id: userId,
          added: true,
        });
      }
      const removed = await attempt(() => thread.members.remove(userId));
      if (isWardenError(removed)) return fail(removed);
      return readOk("thread.remove_member", {
        thread_id: threadId,
        user_id: userId,
        removed: true,
      });
    },
  });
}

/**
 * A resolved channel that must be a thread.
 *
 * `resolveChannel` resolves channels *and* threads from one id space (guards
 * documents why), so the type check lives here rather than in the resolver —
 * a caller that asks for a thread should never silently get a text channel.
 *
 * Takes `| null` because the mutation half calls this from `mutate`'s
 * `refinePermissions`, whose `pass.channel` is `null` for a guild-scoped
 * request; every caller here passes a thread id, so the null branch is
 * unreachable in practice and exists so the narrowing below is a check
 * rather than a cast.
 */
function asThread(
  channel: GuildBasedChannel | null,
  channelId: string,
  action: string,
): ThreadChannel | WardenError {
  if (!channel) {
    return fail({
      error: "invalid_input",
      message: `No thread was resolved for ${channelId}.`,
      remediation: `manage_thread '${action}' needs thread_id — pass one (manage_thread's 'list' shows threads, newest first).`,
      details: { channelId, action },
    });
  }
  if (!channel.isThread()) {
    return fail({
      error: "invalid_input",
      message: `Channel ${channelId} is not a thread.`,
      remediation: `manage_thread '${action}' acts on a thread — pass a thread id (manage_thread's 'list' shows threads; manage_channel's 'list' shows channels).`,
      details: { channelId, action },
    });
  }
  return channel;
}

/**
 * A resolved channel that can *contain* threads — the parent side of
 * `list_archived` and of `create`.
 *
 * Narrowing is left to TypeScript rather than spelled out as a return type:
 * after the `isThread()` and `in` guards, the remaining union is exactly the
 * channels discord.js gives a `.threads` manager, so `parent.threads.
 * fetchArchived` below typechecks against the *real* manager signature
 * instead of a hand-written approximation of it.
 *
 * `| null` for the same reason {@link asThread} takes it: `create` calls this
 * from `mutate`'s `refinePermissions`, whose `pass.channel` is typed nullable
 * even though a `channelId` was passed.
 */
function requireThreadParent(
  channel: GuildBasedChannel | null,
  channelId: string,
  action: string,
) {
  if (!channel) {
    return fail({
      error: "invalid_input",
      message: `No channel was resolved for ${channelId}.`,
      remediation: `manage_thread '${action}' needs channel_id — pass the parent channel (manage_channel's 'list' shows them).`,
      details: { channelId, action },
    });
  }
  if (channel.isThread()) {
    return fail({
      error: "invalid_input",
      message: `Channel ${channelId} is itself a thread.`,
      remediation: `manage_thread '${action}' takes the *parent* channel the threads live in — pass that channel's id (manage_channel's 'list' shows them).`,
      details: { channelId, action },
    });
  }
  if (!("threads" in channel)) {
    return fail({
      error: "invalid_input",
      message: `Channel ${channelId} has no threads (type ${channel.type}).`,
      remediation:
        "Only text, announcement, forum and media channels can hold threads — pass one of those.",
      details: { channelId, channelType: channel.type },
    });
  }
  return channel;
}

/**
 * Turn `before` into the ISO8601 `archive_timestamp` that Discord's archived
 * routes actually filter on.
 *
 * discord.js performs this conversion itself, but it does so by looking the id
 * up in its own cache and then writing the parameter *only if* the lookup
 * succeeded (`if (toUse) query.set(...)`) — so a cursor from before a restart
 * is dropped and the route quietly re-serves page one, which reads as a
 * working cursor rather than as an error. Resolving here means a miss is a
 * failure that names the field to use instead.
 *
 * Both input shapes are accepted because both are what agents have to hand:
 * `archiveTimestamp` (durable, on every returned thread) and the thread id
 * (what a caller naturally re-passes, valid while it is still cached).
 */
function resolveArchivedBefore(
  before: string,
  parent: GuildBasedChannel,
  guild: Guild,
): string | WardenError {
  if (!isCursor(before)) {
    return fail({
      error: "invalid_input",
      message: `before '${before}' is not a cursor list_archived can page with.`,
      remediation:
        "Pass `archiveTimestamp` from the previous page — every thread list_archived returns carries it, and unlike a thread id it keeps working after a restart.",
      details: { before, parentId: parent.id },
    });
  }

  // Not a snowflake ⇒ the schema already proved the *shape* of an ISO
  // timestamp; prove the date is real before anything converts it.
  // `Date.parse` rolls impossible dates forward (2024-02-30 → March 1)
  // instead of failing, and returns NaN for the unparseable — which
  // `toISOString()` would throw as a bare `RangeError`, outside `attempt()`'s
  // mapping, exactly the failure mode `attempt()` exists to prevent.
  if (!isSnowflake(before)) {
    if (parseCursorTime(before) === null) {
      return fail({
        error: "invalid_input",
        message: `before '${before}' is not a timestamp list_archived can page with.`,
        remediation:
          "Pass `archiveTimestamp` from the previous page — every thread list_archived returns carries it (ISO8601 UTC, e.g. 2024-06-01T00:00:00.000Z).",
        details: { before, parentId: parent.id },
      });
    }
    // Passed through exactly as received — Warden does not re-encode it —
    // but the ceiling is not here: discord.js' `fetchArchived` re-encodes a
    // non-snowflake `before` with `new Date(before).toISOString()` on its way
    // to the wire, so a microsecond cursor still arrives at Discord truncated
    // to milliseconds (a `nextBefore` from the previous page already is ms).
    return before;
  }

  const resolved = resolveChannel(guild, before);
  if (
    isWardenError(resolved) ||
    !resolved.isThread() ||
    resolved.parentId !== parent.id
  ) {
    return fail({
      error: "invalid_input",
      message: `before '${before}' is not a cached thread of channel ${parent.id}, so Warden cannot derive the archive timestamp Discord pages by.`,
      remediation:
        "Pass `archiveTimestamp` from the previous page instead — a thread id only resolves while that thread is still in the gateway cache.",
      details: { before, parentId: parent.id },
    });
  }

  const archivedAt = resolved.archiveTimestamp;
  if (!resolved.archived || typeof archivedAt !== "number") {
    return fail({
      error: "invalid_input",
      message: `Thread ${before} is not archived, so it cannot serve as a list_archived cursor.`,
      remediation:
        "Page with `archiveTimestamp` from a previous list_archived response — it is the archive time of a thread that is actually archived.",
      details: { before, parentId: parent.id },
    });
  }

  return new Date(archivedAt).toISOString();
}

export function registerThreadTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "manage_thread",
    {
      title: "Manage threads",
      description:
        "Read and change a server's threads. Reads: 'list' (active threads from the gateway cache — filterable by parent channel and by public/private, newest first), 'list_archived' (archived threads fetched from Discord; requires channel_id, the parent channel, because Discord has no guild-wide archived endpoint — type public/private, before/limit paging), and 'get_member' (whether one user is in a thread, with their joined-at, flags and member record). Writes: 'create' (standalone, from a message via from_message_id, or a forum post with message + applied_tags), 'edit' (name, archived, auto_archive_duration, rate_limit_per_user, locked, invitable), 'delete', 'join', 'leave', 'add_member', 'remove_member'. Every write runs the capability preflight and accepts dry_run; create/edit/delete record your reason in the audit log as warden:manage_thread.",
      inputSchema: z.object({
        action: z
          .enum(THREAD_ACTIONS)
          .describe(
            "What to do. Reads: 'list' active threads from cache, 'list_archived' fetch archived ones from Discord, 'get_member' check one user's membership. Writes: 'create' a thread (channel_id + name), 'edit' one (thread_id + something to change), 'delete' it, 'join'/'leave' it, 'add_member'/'remove_member' a user (thread_id + user_id).",
          ),
        guild_id: optionalId(
          "Guild to work in (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        channel_id: optionalId(
          "Parent channel: required by 'create' and by 'list_archived', an optional filter for 'list'. Ignored by every other action.",
        ),
        thread_id: optionalId(
          "Thread to act on — required by every action except 'list' and 'create'.",
        ),
        user_id: optionalId(
          "User to act on — required by 'get_member', 'add_member' and 'remove_member'.",
        ),
        type: z
          .enum(["public", "private"])
          .describe(
            "'create': make a public or private thread (default public). 'list' / 'list_archived': which threads to return. Ignored elsewhere.",
          )
          .optional(),
        before: optionalCursor(
          "Cursor to page backwards from ('list_archived' only): the `archiveTimestamp` of the oldest thread from the previous page. A thread id also works while Warden is still running.",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum threads to return (1-100, default 50)."),
        name: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Thread name for 'create' (required there) and 'edit' — 1-100 characters.",
          ),
        message: z
          .string()
          .min(1)
          .max(2000)
          .optional()
          .describe(
            "Starter message text for a forum/media post — required by 'create' on those channels, ignored elsewhere.",
          ),
        applied_tags: z
          .array(requiredId("Forum tag id to apply."))
          .max(5)
          .optional()
          .describe(
            "Up to 5 tag ids for a forum/media 'create' — only tags that forum actually has are accepted.",
          ),
        from_message_id: optionalId(
          "Existing message to start the thread from ('create') — required in an announcement channel, whose threads have no standalone form.",
        ),
        auto_archive_duration: z
          .number()
          .int()
          .min(60)
          .max(10_080)
          .optional()
          .describe(
            "Minutes of inactivity before the thread archives itself: 60, 1440, 4320 or 10080 ('create'/'edit').",
          ),
        rate_limit_per_user: z
          .number()
          .int()
          .min(0)
          .max(21_600)
          .optional()
          .describe(
            "Slowmode inside the thread, in seconds (0-21600) — 'create'/'edit'.",
          ),
        invitable: z
          .boolean()
          .optional()
          .describe(
            "Private threads only: whether non-moderators may add others ('create'/'edit').",
          ),
        archived: z
          .boolean()
          .optional()
          .describe(
            "'edit': true archives the thread, false unarchives it. Unarchiving an unlocked thread needs only Send Messages; every other edit of `archived` needs Manage Threads unless Warden created the thread.",
          ),
        locked: z
          .boolean()
          .optional()
          .describe(
            "'edit': lock or unlock the thread — needs Manage Threads, with no thread-creator exception.",
          ),
        reason: REASON_FIELD.optional().describe(
          "Why this is happening — recorded in the server's audit log after Warden's own `warden:manage_thread` prefix for 'create', 'edit' and 'delete'. Discord writes no audit entry for thread membership, so the other actions ignore it.",
        ),
        dry_run: DRY_RUN_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await manageThread(ctx, args)),
  );
}
