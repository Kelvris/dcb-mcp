/**
 * Phase 8 — the member mutations (plan §8.6).
 *
 * The same three promises `write-tools.test.ts` pins, in the order `mutate()`
 * makes them:
 *
 *  1. **Nothing is written before the checks pass.** The fixture bot's
 *     `@everyone` bitfield deliberately lacks `KickMembers`,
 *     `ModerateMembers`, `ManageNicknames`, `MoveMembers`, `DeafenMembers`
 *     and `MuteMembers`, so each gated field has an observable
 *     `missing_permission` — and the spy on the discord.js method / REST
 *     route proves the write never happened. A regression that reorders
 *     `execute` ahead of `preflight` fails here, not in production.
 *  2. **A dry run is the same checks without the write.** `would_perform`
 *     carries the tool and the *curated* params (an avatar's base64 body
 *     becomes its byte count — megabytes of base64 must not reach a
 *     transcript) and the spy proves no write left the process.
 *  3. **The audit reason reaches the call.** Discord records `reason` only
 *     through `X-Audit-Log-Reason`, so the tests assert the exact
 *     `warden:<tool> — <reason>` string on the discord.js method, the REST
 *     options or the prune options.
 *
 * Hierarchy is the members-specific axis. `checkMemberHierarchy` covers
 * self → owner → Administrator (opt-in) → position, and the tests pin *which* tools opt in: `timeout_member` refuses an Administrator target
 * (Discord's own rule for `communication_disabled_until`),
 * `kick_member` deliberately does not (`kickable` is hierarchy-only, and
 * Warden will not invent a restriction Discord does not have).
 *
 * Fixtures are the shared real-discord.js world from `fixtures.ts`: all
 * three members are cached, so `guild.members.fetch(id)` answers from cache
 * (discord.js checks it before REST) and the spy sits on the very instance
 * the tool calls.
 */

import type { GuildMember } from "discord.js";
import {
  GuildMember as DiscordGuildMember,
  PermissionFlagsBits,
  PermissionsBitField,
  Routes,
} from "discord.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import type { ToolContext } from "../src/tools/context.js";
import {
  kickMember,
  pruneMembers,
  timeoutMember,
  updateMember,
} from "../src/tools/members.js";
import type { ToolResult } from "../src/shared/result.js";

import {
  BOT_ID,
  GUILD_ID,
  GENERAL,
  MEMBER_ID,
  MOD_ROLE,
  OWNER_ID,
  VOICE,
  WARDEN_ROLE,
  construct,
  expectFailure,
  expectOk,
  makeContext,
} from "./fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/** A four-character base64 payload: exactly three decoded bytes. */
const DATA_URI = "data:image/png;base64,AAAA";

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

function memberOf(ctx: ToolContext, id = MEMBER_ID): GuildMember {
  const member = guildOf(ctx).members.cache.get(id);
  if (member === undefined) throw new Error(`fixture member ${id} is missing`);
  return member;
}

/**
 * Grant the bot permissions the fixture bitfield deliberately omits (the
 * same helper `write-tools.test.ts` uses): the `Warden` role carries no
 * permissions, so the bot's effective set is exactly `@everyone`'s until a
 * test adds the flag it is about to succeed with. Only the role's bitfield
 * is replaced — discord.js recomputes the member's permissions from
 * `member.roles.cache` on every call, so the real arithmetic still runs and
 * no guard layer is mocked.
 */
function grantBot(ctx: ToolContext, ...bits: bigint[]): void {
  const role = guildOf(ctx).roles.cache.get(WARDEN_ROLE);
  if (role === undefined) throw new Error("fixture role is missing");
  replacePermissions(role, (current) =>
    bits.reduce((acc, bit) => acc | bit, current),
  );
}

function replacePermissions(
  role: { permissions: PermissionsBitField },
  next: (current: bigint) => bigint,
): void {
  (role as { permissions: PermissionsBitField }).permissions =
    new PermissionsBitField(next(role.permissions.bitfield)).freeze();
}

/**
 * An Administrator target: bob rebuilt with the Moderator role, whose
 * bitfield gains Administrator for this test.
 *
 * `construct` is the documented escape hatch for discord.js' private
 * constructors (see fixtures.ts). Moderator sits above Warden, which does
 * not matter here: `checkMemberHierarchy` runs the Administrator test
 * *before* the position test — the order `guards.test.ts` pins — so the
 * refusal below is the Administrator one.
 */
function makeAdminTarget(ctx: ToolContext): GuildMember {
  const guild = guildOf(ctx);
  const role = guild.roles.cache.get(MOD_ROLE);
  if (role === undefined) throw new Error("fixture role is missing");
  replacePermissions(role, (current) => current | PermissionFlagsBits.Administrator);
  const member = construct<GuildMember>(
    DiscordGuildMember,
    ctx.discord.client,
    {
      user: { id: MEMBER_ID, username: "bob", discriminator: "0" },
      roles: [MOD_ROLE],
      joined_at: "2024-01-01T00:00:00.000Z",
    },
    guild,
  );
  guild.members.cache.set(MEMBER_ID, member);
  return member;
}

/**
 * `prune` has two overloads (the `count: false` one answers `null`), and
 * `vi.spyOn(...).mockResolvedValue` types against the *last* one — replacing
 * the instance method sidesteps the overload set entirely, the same trick
 * `write-tools.test.ts` uses for `fetch`. Each test builds its own context,
 * so there is nothing to restore.
 */
function stubPrune(ctx: ToolContext, value: number) {
  const spy = vi.fn().mockResolvedValue(value);
  (guildOf(ctx).members as { prune: unknown }).prune = spy;
  return spy;
}

/** `expectOk` plus the `performed` action name, which every write asserts. */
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

// ---------------------------------------------------------------------------
// update_member
// ---------------------------------------------------------------------------

describe("update_member", () => {
  it("renames with the audit reason", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageNicknames);
    const member = memberOf(ctx);
    const edit = vi.spyOn(member, "edit").mockResolvedValue(member);

    const result = await updateMember(ctx, {
      user_id: MEMBER_ID,
      nickname: "renamed",
      reason: "cleanup",
    });
    const data = expectPerformed(result, "member.updated");
    expect(edit).toHaveBeenCalledWith({
      nick: "renamed",
      reason: "warden:update_member — cleanup",
    });
    expect(data.changed).toEqual(["nickname"]);
    expect(data.member).toMatchObject({ id: MEMBER_ID });
  });

  it("asks only for the flags the passed fields need", async () => {
    const ctx = makeCtx();
    const edit = vi.spyOn(memberOf(ctx), "edit");

    const error = expectFailure(
      await updateMember(ctx, { user_id: MEMBER_ID, mute: true }),
    );
    expect(error.error).toBe("missing_permission");
    // `mute` alone — ManageNicknames/MoveMembers/DeafenMembers are not part
    // of this call, so they must not be demanded with it.
    expect(error.missingPermissions).toEqual(["MuteMembers"]);
    expect(edit).not.toHaveBeenCalled();
  });

  it("deafens once DeafenMembers is granted", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.DeafenMembers);
    const member = memberOf(ctx);
    const edit = vi.spyOn(member, "edit").mockResolvedValue(member);

    const result = await updateMember(ctx, {
      user_id: MEMBER_ID,
      deaf: true,
      reason: "loud",
    });
    expectPerformed(result, "member.updated");
    expect(edit).toHaveBeenCalledWith({
      deaf: true,
      reason: "warden:update_member — loud",
    });
  });

  it("refuses a call that changes nothing before touching Discord", async () => {
    const ctx = makeCtx();
    const edit = vi.spyOn(memberOf(ctx), "edit");
    const patch = vi.spyOn(ctx.discord.client.rest, "patch");

    const error = expectFailure(
      await updateMember(ctx, { user_id: MEMBER_ID }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/nothing to change/);
    expect(edit).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("dry_run reports curated params and never writes", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageNicknames);
    const edit = vi.spyOn(memberOf(ctx), "edit");
    const patch = vi.spyOn(ctx.discord.client.rest, "patch");

    const result = await updateMember(ctx, {
      user_id: MEMBER_ID,
      avatar: DATA_URI,
      dry_run: true,
    });
    const would = wouldPerform(result);
    expect(would.tool).toBe("update_member");
    // The base64 body is replaced by its size — the dry-run echo must not
    // print the payload itself.
    expect(would.params).toMatchObject({
      user_id: MEMBER_ID,
      avatar: "3 bytes",
    });
    expect(edit).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });

  it("sets the guild avatar through raw REST with the reason header", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageNicknames);
    const edit = vi.spyOn(memberOf(ctx), "edit");
    const patch = vi
      .spyOn(ctx.discord.client.rest, "patch")
      .mockResolvedValue({});

    const result = await updateMember(ctx, {
      user_id: MEMBER_ID,
      avatar: DATA_URI,
    });
    const data = expectPerformed(result, "member.updated");
    expect(patch).toHaveBeenCalledWith(Routes.guildMember(GUILD_ID, MEMBER_ID), {
      body: { avatar: DATA_URI },
      reason: "warden:update_member",
    });
    // `avatar` is not a `GuildMemberEditOptions` key — the edit path stays
    // out of it entirely.
    expect(edit).not.toHaveBeenCalled();
    expect(data.changed).toEqual(["avatar"]);
  });

  it("moves a member into a voice channel", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.MoveMembers);
    const member = memberOf(ctx);
    const edit = vi.spyOn(member, "edit").mockResolvedValue(member);

    const result = await updateMember(ctx, {
      user_id: MEMBER_ID,
      voice_channel_id: VOICE,
    });
    expectPerformed(result, "member.updated");
    expect(edit).toHaveBeenCalledWith({
      channel: VOICE,
      reason: "warden:update_member",
    });
  });

  it("disconnects with channel: null", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.MoveMembers);
    const member = memberOf(ctx);
    const edit = vi.spyOn(member, "edit").mockResolvedValue(member);

    const result = await updateMember(ctx, {
      user_id: MEMBER_ID,
      voice_channel_id: null,
    });
    expectPerformed(result, "member.updated");
    expect(edit).toHaveBeenCalledWith({
      channel: null,
      reason: "warden:update_member",
    });
  });

  it("refuses a text channel as a move target", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.MoveMembers);
    const edit = vi.spyOn(memberOf(ctx), "edit");

    const error = expectFailure(
      await updateMember(ctx, {
        user_id: MEMBER_ID,
        voice_channel_id: GENERAL,
      }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/not a voice channel/);
    expect(edit).not.toHaveBeenCalled();
  });

  it("refuses to edit Warden itself", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageNicknames);
    const edit = vi.spyOn(memberOf(ctx), "edit");

    const error = expectFailure(
      await updateMember(ctx, { user_id: BOT_ID, nickname: "nope" }),
    );
    expect(error.error).toBe("target_protected");
    expect(error.message).toMatch(/Warden itself/);
    expect(edit).not.toHaveBeenCalled();
  });

  it("refuses the guild owner", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ManageNicknames);
    const edit = vi.spyOn(memberOf(ctx), "edit");

    const error = expectFailure(
      await updateMember(ctx, { user_id: OWNER_ID, nickname: "nope" }),
    );
    expect(error.error).toBe("target_protected");
    expect(error.message).toMatch(/own 'Test Guild'/);
    expect(edit).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// kick_member
// ---------------------------------------------------------------------------

describe("kick_member", () => {
  it("kicks with the audit reason", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const member = memberOf(ctx);
    const kick = vi.spyOn(member, "kick").mockResolvedValue(member);

    const result = await kickMember(ctx, {
      user_id: MEMBER_ID,
      reason: "spam",
    });
    const data = expectPerformed(result, "member.kicked");
    expect(kick).toHaveBeenCalledWith("warden:kick_member — spam");
    expect(data.user_id).toBe(MEMBER_ID);
    expect(data.kicked).toBe(true);
  });

  it("scrubs a token-shaped reason before it reaches the audit header", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const member = memberOf(ctx);
    const kick = vi.spyOn(member, "kick").mockResolvedValue(member);

    // The header is transport: it leaves the process and Discord files it in
    // the guild audit log, where every moderator with ViewAuditLog reads it.
    // A bot token pasted into `reason` must not survive the trip (plan §4),
    // so `auditReason` scrubs at the seam every mutation shares.
    const pasted = `cleanup ${"A".repeat(24)}.${"B".repeat(8)}.${"C".repeat(30)}`;
    const result = await kickMember(ctx, {
      user_id: MEMBER_ID,
      reason: pasted,
    });
    expectPerformed(result, "member.kicked");
    expect(kick).toHaveBeenCalledWith(
      "warden:kick_member — cleanup [redacted-token]",
    );
  });

  it("refuses without KickMembers and never kicks", async () => {
    const ctx = makeCtx();
    const kick = vi.spyOn(memberOf(ctx), "kick");

    const error = expectFailure(
      await kickMember(ctx, { user_id: MEMBER_ID }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("KickMembers");
    expect(kick).not.toHaveBeenCalled();
  });

  it("dry_run reports would_perform and never kicks", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const kick = vi.spyOn(memberOf(ctx), "kick");

    const result = await kickMember(ctx, {
      user_id: MEMBER_ID,
      reason: "spam",
      dry_run: true,
    });
    const would = wouldPerform(result);
    expect(would.tool).toBe("kick_member");
    expect(would.params).toMatchObject({
      user_id: MEMBER_ID,
      reason: "spam",
    });
    expect(kick).not.toHaveBeenCalled();
  });

  it("honours WARDEN_DRY_RUN even without the argument", async () => {
    const ctx = makeCtx({ WARDEN_DRY_RUN: "true" });
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const kick = vi.spyOn(memberOf(ctx), "kick");

    const result = await kickMember(ctx, { user_id: MEMBER_ID });
    expect(wouldPerform(result).tool).toBe("kick_member");
    expect(kick).not.toHaveBeenCalled();
  });

  it("refuses Warden itself", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const kick = vi.spyOn(memberOf(ctx), "kick");

    const error = expectFailure(await kickMember(ctx, { user_id: BOT_ID }));
    expect(error.error).toBe("target_protected");
    expect(error.message).toMatch(/Warden itself/);
    expect(kick).not.toHaveBeenCalled();
  });

  it("refuses the guild owner", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const kick = vi.spyOn(memberOf(ctx), "kick");

    const error = expectFailure(await kickMember(ctx, { user_id: OWNER_ID }));
    expect(error.error).toBe("target_protected");
    expect(error.message).toMatch(/own 'Test Guild'/);
    expect(kick).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// timeout_member
// ---------------------------------------------------------------------------

describe("timeout_member", () => {
  it("sets a timeout in relative milliseconds with the audit reason", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ModerateMembers);
    const member = memberOf(ctx);
    const timeout = vi.spyOn(member, "timeout").mockResolvedValue(member);

    const result = await timeoutMember(ctx, {
      user_id: MEMBER_ID,
      action: "set",
      duration_minutes: 60,
      reason: "raid",
    });
    const data = expectPerformed(result, "member.timeout");
    // `GuildMember#timeout` takes relative ms and computes the deadline
    // itself — 60 minutes is 3.6M of them, not a Date.
    expect(timeout).toHaveBeenCalledWith(
      60 * 60_000,
      "warden:timeout_member — raid",
    );
    expect(data.duration_minutes).toBe(60);
    expect(data.until).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
    expect(Date.parse(data.until as string)).toBeGreaterThan(Date.now());
  });

  it("clears with null", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ModerateMembers);
    const member = memberOf(ctx);
    const timeout = vi.spyOn(member, "timeout").mockResolvedValue(member);

    const result = await timeoutMember(ctx, {
      user_id: MEMBER_ID,
      action: "clear",
      reason: "appealed",
    });
    const data = expectPerformed(result, "member.timeout");
    expect(timeout).toHaveBeenCalledWith(null, "warden:timeout_member — appealed");
    expect(data.action).toBe("clear");
    expect(data.until).toBeNull();
  });

  it("refuses without ModerateMembers and never times out", async () => {
    const ctx = makeCtx();
    const timeout = vi.spyOn(memberOf(ctx), "timeout");

    const error = expectFailure(
      await timeoutMember(ctx, {
        user_id: MEMBER_ID,
        action: "set",
        duration_minutes: 60,
      }),
    );
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("ModerateMembers");
    expect(timeout).not.toHaveBeenCalled();
  });

  it("requires duration_minutes for action 'set'", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ModerateMembers);
    const timeout = vi.spyOn(memberOf(ctx), "timeout");

    const error = expectFailure(
      await timeoutMember(ctx, { user_id: MEMBER_ID, action: "set" }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/duration_minutes/);
    expect(timeout).not.toHaveBeenCalled();
  });

  it("refuses an Administrator target — the protection kick does not have", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ModerateMembers);
    const member = makeAdminTarget(ctx);
    const timeout = vi.spyOn(member, "timeout");

    const error = expectFailure(
      await timeoutMember(ctx, {
        user_id: MEMBER_ID,
        action: "set",
        duration_minutes: 60,
      }),
    );
    expect(error.error).toBe("target_protected");
    expect(error.message).toMatch(/hold Administrator/);
    expect(timeout).not.toHaveBeenCalled();
  });

  it("dry_run reports would_perform and never times out", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.ModerateMembers);
    const timeout = vi.spyOn(memberOf(ctx), "timeout");

    const result = await timeoutMember(ctx, {
      user_id: MEMBER_ID,
      action: "set",
      duration_minutes: 60,
      dry_run: true,
    });
    const would = wouldPerform(result);
    expect(would.tool).toBe("timeout_member");
    expect(would.params).toMatchObject({
      user_id: MEMBER_ID,
      action: "set",
      duration_minutes: 60,
    });
    expect(timeout).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// prune_members
// ---------------------------------------------------------------------------

describe("prune_members", () => {
  it("prunes with the reason on the options", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 42);

    const result = await pruneMembers(ctx, { days: 7 });
    const data = expectPerformed(result, "member.pruned");
    expect(prune).toHaveBeenCalledWith({
      days: 7,
      dry: false,
      count: true,
      reason: "warden:prune_members",
    });
    expect(data.pruned).toBe(42);
  });

  it("estimates with compute — a real read, not a Warden dry run", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 7);

    const result = await pruneMembers(ctx, { days: 7, compute: true });
    const data = expectPerformed(result, "member.prune_estimate");
    expect(prune).toHaveBeenCalledWith({
      days: 7,
      dry: true,
      count: true,
      reason: "warden:prune_members",
    });
    expect(data.pruned).toBe(7);
  });

  it("passes role_ids through as the prune filter", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 1);

    const result = await pruneMembers(ctx, { days: 3, role_ids: [MOD_ROLE] });
    expectPerformed(result, "member.pruned");
    expect(prune).toHaveBeenCalledWith(
      expect.objectContaining({ roles: [MOD_ROLE] }),
    );
  });

  it("refuses without KickMembers and never prunes", async () => {
    const ctx = makeCtx();
    const prune = stubPrune(ctx, 0);

    const error = expectFailure(await pruneMembers(ctx, { days: 7 }));
    expect(error.error).toBe("missing_permission");
    expect(error.missingPermissions).toContain("KickMembers");
    expect(prune).not.toHaveBeenCalled();
  });

  it("refuses an unknown role id before the manager can throw on it", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 0);

    const error = expectFailure(
      await pruneMembers(ctx, {
        days: 7,
        role_ids: ["999999999999999999"],
      }),
    );
    expect(error.error).toBe("not_found");
    expect(prune).not.toHaveBeenCalled();
  });

  it("refuses @everyone as a prune filter", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 0);

    const error = expectFailure(
      await pruneMembers(ctx, { days: 7, role_ids: [GUILD_ID] }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/@everyone/);
    expect(prune).not.toHaveBeenCalled();
  });

  it("refuses an empty role_ids array — omit the field instead", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 0);

    const error = expectFailure(
      await pruneMembers(ctx, { days: 7, role_ids: [] }),
    );
    expect(error.error).toBe("invalid_input");
    expect(error.message).toMatch(/empty array/);
    expect(prune).not.toHaveBeenCalled();
  });

  it("dry_run reports would_perform and never prunes", async () => {
    const ctx = makeCtx();
    grantBot(ctx, PermissionFlagsBits.KickMembers);
    const prune = stubPrune(ctx, 0);

    const result = await pruneMembers(ctx, { days: 7, dry_run: true });
    const would = wouldPerform(result);
    expect(would.tool).toBe("prune_members");
    expect(would.params).toMatchObject({ days: 7, compute: false });
    expect(prune).not.toHaveBeenCalled();
  });
});
