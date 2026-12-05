/**
 * Members domain (plan §8.6) — three reads (`list_members`, `get_member`,
 * `get_user`) and four mutations (`update_member`, `kick_member`,
 * `timeout_member`, `prune_members`) run through `mutate()`'s plan §6
 * pipeline: preflight → hierarchy probe → dry run → execute.
 *
 * The one design decision worth stating up front: **`list_members` reads the
 * gateway cache, not REST.** `role_id`, `in_voice` and `online` are all
 * cache-only predicates (Discord's list-members endpoint filters on none of
 * them), so honouring them over REST would mean paging the whole member list
 * through Warden for every call. The cache is complete for any bot with the
 * `GuildMembers` intent, and where it is not — a large guild still syncing,
 * or the intent disabled — the payload says so in a note instead of quietly
 * reporting a short list as the truth. `query` is the exception: member
 * search has no cache representation at all, so it always goes to REST.
 */

import type { Guild, GuildMember, GuildMemberEditOptions } from "discord.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { PermissionFlagsBits, Routes } from "discord.js";

import {
  checkMemberHierarchy,
  resolveBotMember,
  resolveChannel,
  resolveGuild,
} from "../discord/guards.js";
import { isWardenError } from "../discord/errors.js";
import {
  serializeMember,
  serializePermissions,
  serializeRole,
  serializeUser,
} from "../discord/serializers/index.js";
import type { SerializedRole } from "../discord/serializers/index.js";
import { compareSnowflakes } from "../shared/ids.js";
import { fail } from "../shared/result.js";
import type { ToolResult } from "../shared/result.js";
import {
  attempt,
  auditReason,
  optionalId,
  readOk,
  requiredId,
  scrubText,
  toCallToolResult,
  DRY_RUN_FIELD,
  REASON_FIELD,
  mutate,
} from "./context.js";
import type { ToolContext } from "./context.js";

const LIST_LIMIT = 100;

export interface ListMembersArgs {
  guild_id?: string;
  limit?: number;
  after?: string;
  query?: string;
  role_id?: string;
  in_voice?: boolean;
  online?: boolean;
}

/** Cache predicate: is this member currently in a voice channel? */
function inVoice(member: GuildMember): boolean {
  return member.voice !== null && member.voice.channelId !== null;
}

/** Cache predicate: is this member online? Absent presence counts as offline. */
function isOnline(member: GuildMember): boolean {
  const status = member.presence?.status;
  return status !== undefined && status !== "offline";
}

export async function listMembers(
  ctx: ToolContext,
  args: ListMembersArgs,
): Promise<ToolResult> {
  const guild = resolveGuild(
    ctx.discord,
    args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
  );
  if (isWardenError(guild)) return guild;

  const limit = args.limit ?? LIST_LIMIT;
  const notes: string[] = [];

  // `query` searches by username — a REST-only capability, so it takes the
  // API path regardless of what the cache holds, and the cache filters below
  // do not apply to its results.
  if (args.query !== undefined) {
    const found = await attempt(() =>
      guild.members.search({ query: args.query as string, limit }),
    );
    if (isWardenError(found)) return fail(found);
    const members = [...found.values()]
      .map((member) => serializeMember(member))
      .sort((a, b) => compareSnowflakes(a.id, b.id));
    return readOk(
      "member.list",
      { members, count: members.length, limit, query: args.query },
      [
        "Member search is a Discord-side query on username — role_id/in_voice/online are not applied to its results; filter those client-side.",
      ],
    );
  }

  const candidates = [...guild.members.cache.values()];
  const filtered = candidates
    .filter((member) => args.role_id === undefined || member.roles.cache.has(args.role_id))
    .filter((member) => args.in_voice !== true || inVoice(member))
    .filter((member) => args.online !== true || isOnline(member))
    // One comparator on *both* sides of this pair (see `compareSnowflakes`):
    // a length-first sort with a lexicographic filter — what this was — drops
    // every id whose length differs from `after` whenever its first digit is
    // lower, and an agent reads that hole as "no more members".
    .sort((a, b) => compareSnowflakes(a.id, b.id))
    .filter(
      (member) =>
        args.after === undefined || compareSnowflakes(member.id, args.after) > 0,
    )
    .slice(0, limit);

  if (
    guild.memberCount !== null &&
    guild.members.cache.size < guild.memberCount
  ) {
    notes.push(
      `Only ${guild.members.cache.size} of ${guild.memberCount} members are cached — the list is partial. ` +
        "Retry in a few seconds, or use query to search Discord directly.",
    );
  }
  if (args.in_voice === true || args.online === true) {
    notes.push(
      "in_voice/online are answered from the gateway cache (Discord's list endpoint cannot filter on them).",
    );
  }

  const members = filtered.map((member) => serializeMember(member));
  // `notes` is not optional here: it is the *only* place the partial-cache and
  // cache-filter disclosures exist, and dropping them would report a short
  // list as complete — the exact failure the module header commits to avoid.
  return readOk("member.list", { members, count: members.length, limit }, notes);
}

export async function getMember(
  ctx: ToolContext,
  args: { guild_id?: string; user_id: string; channel_id?: string },
): Promise<ToolResult> {
  const guild = resolveGuild(
    ctx.discord,
    args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
  );
  if (isWardenError(guild)) return guild;

  const notes: string[] = [];
  let member = guild.members.cache.get(args.user_id);
  if (!member) {
    // Not cached is normal (the member may have left, or never joined): REST
    // is the authority here, and a 404 from it maps to the same not_found the
    // guards use.
    const fetched = await attempt(() => guild.members.fetch(args.user_id));
    if (isWardenError(fetched)) return fail(fetched);
    member = fetched;
  }

  const roles: SerializedRole[] = [...member.roles.cache.values()]
    // The @everyone role is seeded into every member's role cache by
    // discord.js (the same row `serializeMember` drops): reporting it here
    // would hand an agent a role it can neither assign nor remove, so it is
    // filtered out for consistency with `member.roles` in the payload below.
    .filter((role) => role.id !== guild.id)
    .map((role) => serializeRole(role))
    .sort((a, b) => (b.position ?? -1) - (a.position ?? -1));

  let effectivePermissions: string[] = [];
  if (args.channel_id !== undefined) {
    const channel = resolveChannel(guild, args.channel_id);
    if (isWardenError(channel)) return channel;
    const permissions = channel.permissionsFor(member);
    if (permissions === null) {
      notes.push(
        `Warden could not resolve this channel's permissions (${channel.id}) — the effective permission list is empty until it can.`,
      );
    } else {
      effectivePermissions = serializePermissions(permissions);
    }
  } else {
    effectivePermissions = serializePermissions(member.permissions);
  }

  // The hierarchy verdict is the whole reason `get_member` is more than a
  // serializer call: plan §6's preflight exists because agents discover
  // hierarchy the hard way. Here it is *reported*, not enforced — a read
  // must still answer for a member Warden could never act on.
  const verdict = hierarchyVerdict(ctx, guild, member);

  const data = {
    member: serializeMember(member),
    roles,
    effectivePermissions,
    hierarchy: verdict,
    inVoice: inVoice(member),
    // `voice` is a live discord.js object; only the id-bearing fields matter.
    voiceChannelId: member.voice?.channelId ?? null,
    communicationDisabledUntil:
      member.communicationDisabledUntilTimestamp !== null
        ? new Date(member.communicationDisabledUntilTimestamp).toISOString()
        : null,
    isOwner: member.id === guild.ownerId,
  };
  return readOk("member.get", data, notes);
}

/**
 * What `get_member` reports about hierarchy (see {@link hierarchyVerdict}).
 *
 * Two shapes rather than one optional-laden object: an agent branches on
 * `canAct`, and the details that only exist in one of the two cases are
 * required there instead of optional everywhere.
 */
export type HierarchyVerdict =
  | {
      canAct: true;
      botTopRole: { id: string; name: string; position: number };
      targetTopRole: { id: string; name: string; position: number };
    }
  | {
      canAct: false;
      /** The `error` kind of the refusal: role_hierarchy, target_protected… */
      reason: string;
      message: string;
      remediation: string;
      bot?: { role: string; position: number };
      target?:
        | { role: string; position: number }
        | { user: string; protected: string };
    };

/**
 * "Would Warden be able to act on this member?" — plan §6's checks, run for
 * their *diagnosis* instead of their verdict.
 *
 * A read must still answer for a member Warden could never act on, so
 * nothing here fails the tool: the refusal (or the reason it cannot be
 * judged) is reported as data, with the same message and remediation the
 * mutation would have received.
 */
function hierarchyVerdict(
  ctx: ToolContext,
  guild: Guild,
  member: GuildMember,
): HierarchyVerdict {
  const botMember = resolveBotMember(ctx.discord, guild);
  if (isWardenError(botMember)) {
    return {
      canAct: false,
      reason: botMember.error,
      message:
        "Warden's own member is not cached in this guild yet, so the hierarchy cannot be judged.",
      remediation:
        "Retry in a few seconds; get_bot_status shows whether the guild finished loading.",
    };
  }

  const check = checkMemberHierarchy(botMember, member, { action: "act on" });
  if (check === null) {
    return {
      canAct: true,
      botTopRole: {
        id: botMember.roles.highest.id,
        name: scrubText(botMember.roles.highest.name),
        position: botMember.roles.highest.position,
      },
      targetTopRole: {
        id: member.roles.highest.id,
        name: scrubText(member.roles.highest.name),
        position: member.roles.highest.position,
      },
    };
  }
  // The structured error itself — message, positions, remediation — is the
  // most useful shape here, so it is reported verbatim (scrubbed on the way
  // out by readOk) alongside the boolean an agent branches on.
  return {
    canAct: false,
    reason: check.error,
    message: check.message,
    remediation: check.remediation,
    ...(check.bot !== undefined ? { bot: check.bot } : {}),
    ...(check.target !== undefined ? { target: check.target } : {}),
  };
}

export async function getUser(
  ctx: ToolContext,
  args: { user_id: string },
): Promise<ToolResult> {
  // No guild needed: this is the one read that works outside a server, which
  // is what makes it useful for "who is this id" after an event or an audit
  // entry named someone Warden has never seen.
  const user = await attempt(() => ctx.discord.client.users.fetch(args.user_id));
  if (isWardenError(user)) return fail(user);
  return readOk("user.get", { user: serializeUser(user) });
}

// ---------------------------------------------------------------------------
// Member mutations (plan §8.6) — update, kick, timeout, prune
// ---------------------------------------------------------------------------

/** Voice move target: a channel id or null to disconnect. */
type VoiceTarget = string | null;

interface UpdateMemberArgs {
  guild_id?: string;
  user_id: string;
  nickname?: string | null;
  avatar?: string | null; // base64 data URI
  voice_channel_id?: VoiceTarget;
  deaf?: boolean;
  mute?: boolean;
  reason?: string;
  dry_run?: boolean;
}

/**
 * The guild flags one `update_member` call needs, decided from the arguments
 * alone (plan §6: state what is knowable up front, refine the rest later).
 *
 * Each field maps to the permission Discord's own "Modify Guild Member" table
 * lists for it. `avatar` is the one exception: the table documents no
 * permission for it (discord.js omits the field from `GuildMemberEditOptions`
 * for the same reason), so it takes `ManageNicknames` — the documented
 * permission for the sibling per-member cosmetic field on the same endpoint —
 * rather than an invented flag (plan §8.6's "MANAGE_MEMBERS" is not a
 * Discord permission). If Discord wants more, the call fails with a
 * structured `missing_permission` from the API rather than a silent pass.
 */
function updateMemberPermissions(args: UpdateMemberArgs): bigint[] {
  const permissions: bigint[] = [];
  if (args.nickname !== undefined) permissions.push(PermissionFlagsBits.ManageNicknames);
  if (args.avatar !== undefined) permissions.push(PermissionFlagsBits.ManageNicknames);
  if (args.voice_channel_id !== undefined) permissions.push(PermissionFlagsBits.MoveMembers);
  if (args.deaf !== undefined) permissions.push(PermissionFlagsBits.DeafenMembers);
  if (args.mute !== undefined) permissions.push(PermissionFlagsBits.MuteMembers);
  return permissions;
}

/**
 * How large a base64 data URI actually is, in bytes — the dry-run echo must
 * not print megabytes of base64 into a transcript (see `MutationSpec.params`).
 */
function avatarByteCount(dataUri: string): number {
  const comma = dataUri.indexOf(",");
  const payload = comma === -1 ? dataUri : dataUri.slice(comma + 1);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

export async function updateMember(
  ctx: ToolContext,
  args: UpdateMemberArgs,
): Promise<ToolResult> {
  return mutate(ctx, {
    tool: "update_member",
    performed: "member.updated",
    request: {
      tool: "update_member",
      guildId: args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
      guildPermissions: updateMemberPermissions(args),
      channelPermissions: [],
      // No member target here: the hierarchy layer needs the *resolved*
      // member (its top role is only knowable after a fetch), so it runs in
      // `refinePermissions` below rather than against an unresolved id.
      targetMember: null,
      targetRole: null,
      action: "update",
    },
    refinePermissions: async (pass) => {
      // A shape check that needs no Discord fact, first: an agent that named
      // nothing should not be told about permissions before being told about
      // its own call.
      if (updateMemberPermissions(args).length === 0) {
        return fail({
          error: "invalid_input",
          message:
            "update_member was given nothing to change — pass at least one of nickname, avatar, voice_channel_id, deaf, mute.",
          remediation:
            "Include one field to change (get_member shows the current values).",
          details: { user_id: args.user_id },
        });
      }

      const member = await attempt(() => pass.guild.members.fetch(args.user_id));
      if (isWardenError(member)) return fail(member);
      const hierarchy = checkMemberHierarchy(pass.botMember, member, {
        action: "update",
      });
      if (hierarchy !== null) return hierarchy;

      // A move names a channel; `null` is Discord's own "disconnect" and needs
      // no resolution. Anything else must exist *and* be voice — a text
      // channel here would be a 400 from Discord with a far worse message.
      if (args.voice_channel_id !== undefined && args.voice_channel_id !== null) {
        const channel = resolveChannel(pass.guild, args.voice_channel_id);
        if (isWardenError(channel)) return channel;
        if (!channel.isVoiceBased()) {
          return fail({
            error: "invalid_input",
            message: `Channel ${args.voice_channel_id} is not a voice channel — a member can only be moved into voice.`,
            remediation:
              "Pass a voice channel id (manage_channel's 'list' shows them), or null to disconnect.",
            details: { channel_id: args.voice_channel_id },
          });
        }
      }
      return [];
    },
    // Curated, never raw: the avatar's base64 body becomes its byte count
    // before it reaches a transcript (see MutationSpec.params).
    params: {
      user_id: args.user_id,
      nickname: args.nickname,
      avatar:
        args.avatar === undefined
          ? undefined
          : args.avatar === null
            ? null
            : `${avatarByteCount(args.avatar)} bytes`,
      voice_channel_id: args.voice_channel_id,
      deaf: args.deaf,
      mute: args.mute,
      reason: args.reason ?? null,
    },
    dryRun: args.dry_run,
    execute: async (pass) => {
      const reason = auditReason("update_member", args.reason);
      const fetched = await attempt(() => pass.guild.members.fetch(args.user_id));
      if (isWardenError(fetched)) return fail(fetched);
      // Declared, not inferred: `member` is reassigned below, and a `let`
      // captured inside the `attempt()` closure would otherwise widen back to
      // `GuildMember | WardenError` (TypeScript does not carry narrowing into
      // callbacks for mutable bindings).
      let member: GuildMember = fetched;

      const changed: string[] = [];
      const options: GuildMemberEditOptions = { reason };
      if (args.nickname !== undefined) {
        options.nick = args.nickname;
        changed.push("nickname");
      }
      if (args.voice_channel_id !== undefined) {
        // `GuildMemberEditOptions.channel` takes the id (discord.js resolves
        // it against the guild) or `null`, which disconnects.
        options.channel = args.voice_channel_id;
        changed.push("voice_channel_id");
      }
      if (args.deaf !== undefined) {
        options.deaf = args.deaf;
        changed.push("deaf");
      }
      if (args.mute !== undefined) {
        options.mute = args.mute;
        changed.push("mute");
      }
      if (args.avatar !== undefined) changed.push("avatar");

      const hasEditFields =
        options.nick !== undefined ||
        options.channel !== undefined ||
        options.deaf !== undefined ||
        options.mute !== undefined;
      if (hasEditFields) {
        const edited = await attempt(() => member.edit(options));
        if (isWardenError(edited)) return fail(edited);
        member = edited;
      }
      if (args.avatar !== undefined) {
        // The guild avatar is not a `GuildMemberEditOptions` key — the raw
        // REST call carries it (and the audit header) directly, the same seam
        // `delete_message` uses where discord.js drops a reason.
        const patched = await attempt(() =>
          ctx.discord.client.rest.patch(
            Routes.guildMember(pass.guild.id, args.user_id),
            { body: { avatar: args.avatar }, reason },
          ),
        );
        if (isWardenError(patched)) return fail(patched);
        // Raw REST responses do not update the cache, so re-read rather than
        // report a member whose avatar is still the old one.
        const refreshed = await attempt(() =>
          pass.guild.members.fetch(args.user_id),
        );
        if (isWardenError(refreshed)) return fail(refreshed);
        member = refreshed;
      }

      return readOk("member.updated", {
        member: serializeMember(member),
        changed,
      });
    },
  });
}

interface KickMemberArgs {
  guild_id?: string;
  user_id: string;
  reason?: string;
  dry_run?: boolean;
}

export async function kickMember(
  ctx: ToolContext,
  args: KickMemberArgs,
): Promise<ToolResult> {
  const reason = auditReason("kick_member", args.reason);
  return mutate(ctx, {
    tool: "kick_member",
    performed: "member.kicked",
    request: {
      tool: "kick_member",
      guildId: args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
      guildPermissions: [PermissionFlagsBits.KickMembers],
      channelPermissions: [],
      targetMember: null,
      targetRole: null,
      action: "kick",
    },
    refinePermissions: async (pass) => {
      const member = await attempt(() => pass.guild.members.fetch(args.user_id));
      if (isWardenError(member)) return fail(member);
      // Deliberately *no* `protectAdministrator`: `kickable` is
      // hierarchy-only, so an Administrator refusal here would be a
      // restriction Discord does not have (self and owner are covered by
      // `checkMemberHierarchy` itself).
      const hierarchy = checkMemberHierarchy(pass.botMember, member, {
        action: "kick",
      });
      if (hierarchy !== null) return hierarchy;
      return [];
    },
    params: { user_id: args.user_id, reason: args.reason ?? null },
    dryRun: args.dry_run,
    execute: async (pass) => {
      const member = await attempt(() => pass.guild.members.fetch(args.user_id));
      if (isWardenError(member)) return fail(member);
      const kicked = await attempt(() => member.kick(reason));
      if (isWardenError(kicked)) return fail(kicked);
      return readOk("member.kicked", { user_id: args.user_id, kicked: true });
    },
  });
}

interface TimeoutMemberArgs {
  guild_id?: string;
  user_id: string;
  action: "set" | "clear";
  duration_minutes?: number;
  reason?: string;
  dry_run?: boolean;
}

export async function timeoutMember(
  ctx: ToolContext,
  args: TimeoutMemberArgs,
): Promise<ToolResult> {
  const reason = auditReason("timeout_member", args.reason);
  return mutate(ctx, {
    tool: "timeout_member",
    performed: "member.timeout",
    request: {
      tool: "timeout_member",
      guildId: args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
      guildPermissions: [PermissionFlagsBits.ModerateMembers],
      channelPermissions: [],
      targetMember: null,
      targetRole: null,
      action: "timeout",
    },
    refinePermissions: async (pass) => {
      const member = await attempt(() => pass.guild.members.fetch(args.user_id));
      if (isWardenError(member)) return fail(member);
      // `protectAdministrator` is Discord's own rule for timeouts (the docs
      // state `communication_disabled_until` 403s for a target holding
      // Administrator), so it is enabled here — unlike kick, where it would
      // be policy with no citation. Self and owner are covered by
      // `checkMemberHierarchy` itself.
      const hierarchy = checkMemberHierarchy(pass.botMember, member, {
        action: "timeout",
        protectAdministrator: true,
      });
      if (hierarchy !== null) return hierarchy;
      return [];
    },
    params: {
      user_id: args.user_id,
      action: args.action,
      duration_minutes: args.duration_minutes,
      reason: args.reason ?? null,
    },
    dryRun: args.dry_run,
    // Layer 4: `set` without a duration would otherwise reach Discord as a
    // PATCH with no `communication_disabled_until` — a silent no-op. Runs
    // after the permission layer and before the dry-run short-circuit so a
    // dry run validates what a real call would.
    validate: () => {
      if (args.action === "set" && args.duration_minutes === undefined) {
        return fail({
          error: "invalid_input",
          message: "timeout_member 'set' needs duration_minutes — how long the timeout lasts.",
          remediation:
            "Pass duration_minutes (1-40320, max 28 days), or action 'clear' to remove an active timeout.",
          details: { action: args.action },
        });
      }
      return null;
    },
    execute: async (pass) => {
      const member = await attempt(() => pass.guild.members.fetch(args.user_id));
      if (isWardenError(member)) return fail(member);

      if (args.action === "set") {
        const minutes = args.duration_minutes;
        if (minutes === undefined) {
          // Unreachable — `validate` above refuses this — but a future
          // refactor that reorders the pipeline must not send a no-op.
          return fail({
            error: "invalid_input",
            message: "timeout_member 'set' needs duration_minutes — how long the timeout lasts.",
            remediation: "Pass duration_minutes (1-40320, max 28 days).",
            details: { action: args.action },
          });
        }
        // `GuildMember#timeout` takes *relative* milliseconds and computes
        // the absolute deadline itself; `until` below is what Discord will
        // store, reported so the caller can quote it back.
        const until = Date.now() + minutes * 60_000;
        const timedOut = await attempt(() =>
          member.timeout(minutes * 60_000, reason),
        );
        if (isWardenError(timedOut)) return fail(timedOut);
        return readOk("member.timeout", {
          user_id: args.user_id,
          action: "set",
          duration_minutes: minutes,
          until: new Date(until).toISOString(),
        });
      }

      const cleared = await attempt(() => member.timeout(null, reason));
      if (isWardenError(cleared)) return fail(cleared);
      return readOk("member.timeout", {
        user_id: args.user_id,
        action: "clear",
        until: null,
      });
    },
  });
}

interface PruneMembersArgs {
  guild_id?: string;
  days: number;
  role_ids?: string[];
  /** Discord's own `dry` — a read-only estimate, not a Warden dry run. */
  compute?: boolean;
  dry_run?: boolean;
}

export async function pruneMembers(
  ctx: ToolContext,
  args: PruneMembersArgs,
): Promise<ToolResult> {
  // `compute` changes which envelope the caller asked for, so it is part of
  // `performed` rather than a note: an estimate and a real prune are
  // different answers to different questions.
  const performed =
    args.compute === true ? "member.prune_estimate" : "member.pruned";
  return mutate(ctx, {
    tool: "prune_members",
    performed,
    request: {
      tool: "prune_members",
      guildId: args.guild_id ?? ctx.config.WARDEN_GUILD_ID,
      guildPermissions: [PermissionFlagsBits.KickMembers],
      channelPermissions: [],
      targetMember: null,
      targetRole: null,
      action: "prune members of",
    },
    refinePermissions: async (pass) => {
      // `GuildMemberManager.prune` passes each id through
      // `roles.resolveId`, which hands any *string* straight back without a
      // cache lookup — so an unknown id would sail through the manager and
      // only fail as an opaque Discord API error, and a managed or
      // @everyone id would be accepted silently. Every id is pre-checked
      // here so the failure is a structured Warden error instead.
      if (args.role_ids !== undefined) {
        for (const roleId of args.role_ids) {
          const role = pass.guild.roles.cache.get(roleId);
          if (!role) {
            return fail({
              error: "not_found",
              message: `Role ${roleId} is not in this guild — a prune cannot filter on it.`,
              remediation:
                "Pass only role ids from this guild (manage_role's 'list' shows them).",
              details: { role_id: roleId },
            });
          }
          if (role.managed) {
            return fail({
              error: "invalid_input",
              message: `Role ${roleId} is managed by an integration and cannot be used to filter a prune.`,
              remediation: "Omit managed roles from role_ids.",
              details: { role_id: roleId },
            });
          }
          if (role.id === pass.guild.id) {
            return fail({
              error: "invalid_input",
              message: "@everyone cannot be used to filter a prune — it selects every member.",
              remediation:
                "Omit the @everyone role id from role_ids (omit the field entirely to prune all roles).",
              details: { role_id: roleId },
            });
          }
        }
      }
      return [];
    },
    params: {
      days: args.days,
      role_ids: args.role_ids ?? null,
      compute: args.compute ?? false,
    },
    // `dry_run` only: `compute` is a real (read-only) Discord call, not the
    // plan §6 dry run — short-circuiting it would answer "all checks
    // passed" where the caller asked for a number.
    dryRun: args.dry_run,
    validate: () => {
      if (args.role_ids !== undefined && args.role_ids.length === 0) {
        return fail({
          error: "invalid_input",
          message: "role_ids cannot be an empty array — omit it to prune every role.",
          remediation:
            "Pass at least one role id to filter the prune, or omit role_ids entirely.",
          details: { role_ids: args.role_ids },
        });
      }
      return null;
    },
    execute: async (pass) => {
      // `dry: args.compute` selects Discord's GET estimate vs the POST that
      // actually prunes. `count: true` asks the POST for `compute_prune_count`
      // too — the count *is* this tool's answer (plan §8.6: "returns pruned
      // count"), so it is stated explicitly rather than inherited from
      // Discord's remote default. The reason rides along either way — Discord
      // writes a PRUNE audit entry.
      const pruned = await attempt(() =>
        pass.guild.members.prune({
          days: args.days,
          dry: args.compute === true,
          count: true,
          ...(args.role_ids !== undefined ? { roles: args.role_ids } : {}),
          reason: auditReason("prune_members"),
        }),
      );
      if (isWardenError(pruned)) return fail(pruned);
      return readOk(performed, { pruned });
    },
  });
}



export function registerMemberTools(server: McpServer, ctx: ToolContext): void {
  // --- Reads (Phase 6) ---
  server.registerTool(
    "list_members",
    {
      title: "List members",
      description:
        "List members of a server Warden is in, ordered by id (join order). Filter by role_id, in_voice or online (answered from the gateway cache), page with limit/after, or search usernames with query (Discord-side search). A note flags a partial cache rather than reporting a short list as complete. Requires no permissions beyond membership.",
      inputSchema: z.object({
        guild_id: optionalId(
          "Guild to read (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum members to return (1-100, default 100)."),
        after: optionalId(
          "Return only members whose id is greater than this — pass the previous call's last id to page forward.",
        ),
        query: z
          .string()
          .min(1)
          .max(100)
          .optional()
          .describe(
            "Username search (Discord-side). Incompatible with the cache filters below.",
          ),
        role_id: optionalId("Only members holding this role."),
        in_voice: z
          .boolean()
          .optional()
          .describe("Only members currently in a voice channel (cache)."),
        online: z
          .boolean()
          .optional()
          .describe(
            "Only members whose presence is not offline (cache; needs the Presence intent).",
          ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await listMembers(ctx, args)),
  );

  server.registerTool(
    "get_member",
    {
      title: "Get member",
      description:
        "One member of a server, in detail: user object, roles (with positions and managed flags), effective permissions (guild-wide, or of one channel when channel_id is given), voice state, timeout expiry, and a hierarchy verdict — whether Warden could act on them at all, with the exact reason and fix when it could not. Fetched from Discord when the member is not cached; answers not_found for someone who is not in the guild.",
      inputSchema: z.object({
        guild_id: optionalId(
          "Guild to read (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        user_id: requiredId("Member to describe."),
        channel_id: optionalId(
          "Report this member's effective permissions in this channel instead of their guild-wide ones.",
        ),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await getMember(ctx, args)),
  );

  server.registerTool(
    "get_user",
    {
      title: "Get user",
      description:
        "Global user object by id — username, display name, avatar, bot flag, account flags and creation date. Works outside any server (no guild_id), which makes it the way to identify an id seen in an event, an audit entry or a ban list. Answers not_found for an id Discord does not know.",
      inputSchema: z.object({
        user_id: requiredId("User to describe."),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await getUser(ctx, args)),
  );
  // --- Mutations (Phase 8) ---
  server.registerTool(
    "update_member",
    {
      title: "Update member",
      description:
        "Edit a member's nickname, avatar, voice channel, deaf or mute state. Warden's own top role must be higher than the target's (cannot edit itself or roles above). Changing nickname or avatar requires ManageNicknames; voice move requires MoveMembers; deaf requires DeafenMembers; mute requires MuteMembers. dry_run applies.",
      inputSchema: z.object({
        guild_id: optionalId(
          "Guild to act in (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        user_id: requiredId("Member to edit."),
        nickname: z
          .string()
          .max(32)
          .nullable()
          .optional()
          .describe("New guild nickname, or null to clear (max 32 chars)."),
        avatar: z
          .string()
          .nullable()
          .optional()
          .describe("Guild avatar as a base64 data URI (e.g. data:image/png;base64,...), or null to clear."),
        voice_channel_id: z
          .string()
          .nullable()
          .optional()
          .describe(
            "Voice channel id to move the member into, or null to disconnect. Must be a voice channel.",
          ),
        deaf: z.boolean().optional().describe("Deafen in voice (requires DeafenMembers)."),
        mute: z.boolean().optional().describe("Mute in voice (requires MuteMembers)."),
        reason: REASON_FIELD,
        dry_run: DRY_RUN_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await updateMember(ctx, args)),
  );

  server.registerTool(
    "kick_member",
    {
      title: "Kick member",
      description:
        "Remove a member from the server. Requires KickMembers and Warden's top role above the target's. Cannot kick Warden itself or the guild owner.",
      inputSchema: z.object({
        guild_id: optionalId(
          "Guild to act in (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        user_id: requiredId("Member to remove."),
        reason: REASON_FIELD,
        dry_run: DRY_RUN_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await kickMember(ctx, args)),
  );

  server.registerTool(
    "timeout_member",
    {
      title: "Timeout member",
      description:
        "Set or clear a member's communication timeout (timeout in Discord, up to 28 days). Requires ModerateMembers. Cannot timeout Warden, the guild owner, or any member with Administrator. Hierarchy-checked: target's top role must be below Warden's.",
      inputSchema: z.object({
        guild_id: optionalId(
          "Guild to act in (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        user_id: requiredId("Member to timeout."),
        action: z
          .enum(["set", "clear"])
          .describe("'set' starts a timeout (duration_minutes required); 'clear' removes an active one."),
        duration_minutes: z
          .number()
          .int()
          .min(1)
          .max(40320)
          .optional()
          .describe("Timeout duration in minutes (1-40320, max 28 days). Required for action='set'."),
        reason: REASON_FIELD,
        dry_run: DRY_RUN_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await timeoutMember(ctx, args)),
  );

  server.registerTool(
    "prune_members",
    {
      title: "Prune members",
      description:
        "Bulk-remove inactive members by days and roles. compute=true returns an estimate without pruning (a real read-only call); omit compute to actually prune. dry_run is separate: it runs every check and reports would_perform without touching Discord either way. Requires KickMembers. Max 30 days; role_ids (max 100) limit to holders of those roles.",
      inputSchema: z.object({
        guild_id: optionalId(
          "Guild to act in (default: WARDEN_GUILD_ID, the one-server setup).",
        ),
        days: z
          .number()
          .int()
          .min(1)
          .max(30)
          .describe("Inactivity threshold in days (1-30)."),
        role_ids: z
          .array(z.string().min(1).max(32))
          .max(100)
          .optional()
          .describe(
            "Only prune members holding at least one of these roles (max 100, omit for all roles).",
          ),
        compute: z
          .boolean()
          .optional()
          .describe(
            "true: return the estimated count without pruning (a real read-only GET); false/omitted: actually prune. Distinct from dry_run, which only reports would_perform.",
          ),
        dry_run: DRY_RUN_FIELD,
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => toCallToolResult(await pruneMembers(ctx, args)),
  );
}
