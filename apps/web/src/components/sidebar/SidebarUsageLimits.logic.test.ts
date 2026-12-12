import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderUsageWindow,
  type UsageLimitSourceSnapshot,
} from "@t3tools/contracts";
import { remainingPercent } from "@t3tools/shared/usageLimits";
import { describe, expect, it } from "vite-plus/test";

import { sidebarUsage } from "./SidebarUsageLimits.logic";

const now = Date.parse("2026-10-28T20:00:00.000Z");
const checkedAt = "2026-10-28T20:00:00.000Z";
const claude = ProviderDriverKind.make("claudeAgent");

const windows = (session: number, weekly: number) => [
  {
    id: "five_hour",
    kind: "session" as const,
    label: "5-hour",
    usedPercent: session,
    resetsAt: "2026-10-28T23:00:00.000Z",
  },
  {
    id: "seven_day",
    kind: "weekly" as const,
    label: "Weekly",
    usedPercent: weekly,
    resetsAt: "2026-10-30T20:30:00.000Z",
  },
  {
    id: "seven_day_fable",
    kind: "weekly" as const,
    label: "Weekly · Fable",
    usedPercent: weekly,
    resetsAt: "2026-10-30T20:30:00.000Z",
  },
];

const hub: UsageLimitSourceSnapshot = {
  id: "hub" as UsageLimitSourceSnapshot["id"],
  kind: "cliproxy",
  label: "Home hub",
  checkedAt,
  accounts: [
    {
      id: "a.json",
      driver: claude,
      email: "alpha@example.com",
      usageLimits: { checkedAt, windows: windows(12, 40) },
    },
    {
      id: "b.json",
      driver: claude,
      email: "beta@example.com",
      usageLimits: { checkedAt, windows: windows(95, 80) },
    },
    {
      id: "c.json",
      driver: ProviderDriverKind.make("codex"),
      email: "gone@example.com",
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    },
  ],
};

// The same login as hub account "alpha", read directly by a Claude instance.
const directAlpha = {
  instanceId: ProviderInstanceId.make("claude"),
  driver: claude,
  enabled: true,
  installed: true,
  version: "2.1.312",
  status: "ready",
  auth: { status: "authenticated", email: "alpha@example.com" },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: { checkedAt, windows: windows(12, 40) },
} as unknown as ServerProvider;

const usage = (input: { providers?: ServerProvider[]; sources?: UsageLimitSourceSnapshot[] }) =>
  sidebarUsage(
    new Map([
      [
        EnvironmentId.make("local"),
        {
          entry: { target: { label: "This Mac" } },
          serverConfig: {
            providers: input.providers ?? [],
            usageLimitSources: input.sources ?? [],
          },
        },
      ],
    ]),
    now,
  );

const bars = (shown: readonly ServerProviderUsageWindow[]) =>
  shown.map((window) => [window.label, remainingPercent(window)]);

describe("sidebarUsage", () => {
  it("lists each account once with its 5-hour and weekly windows, deduping a direct login", () => {
    const { pools, accounts } = usage({ providers: [directAlpha], sources: [hub] });

    expect(pools).toEqual([]);
    expect(accounts.map((account) => [account.provider, account.identity])).toEqual([
      ["Claude", "alpha@example.com"],
      ["Claude", "beta@example.com"],
    ]);
    expect(bars(accounts[0]!.windows)).toEqual([
      ["5-hour", 88],
      ["Weekly", 60],
    ]);
    expect(accounts.map((account) => [account.label, remainingPercent(account.primary)])).toEqual([
      ["alpha", 60],
      ["beta", 20],
    ]);
  });

  it("pools a hub-routed instance's accounts into one entry", () => {
    const routed = {
      ...directAlpha,
      instanceId: ProviderInstanceId.make("claude_hub"),
      auth: { status: "authenticated" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    } as unknown as ServerProvider;
    const { pools, accounts } = usage({
      providers: [directAlpha, routed],
      sources: [{ ...hub, pooledInstanceIds: [routed.instanceId] }],
    });

    expect(pools).toHaveLength(1);
    expect(pools[0]!.name).toBe("Claude · hub");
    expect(bars(pools[0]!.windows)).toEqual([
      ["5-hour", 46],
      ["Weekly", 40],
    ]);
    expect(
      pools[0]!.members.map((member) => [
        member.label,
        member.window ? remainingPercent(member.window) : null,
      ]),
    ).toEqual([
      ["alpha", 60],
      ["beta", 20],
    ]);
    // The direct login of a pooled account does not repeat below the pool.
    expect(accounts).toEqual([]);
  });

  it("shows an Antigravity account's Gemini limits only", () => {
    const antigravity = {
      ...directAlpha,
      instanceId: ProviderInstanceId.make("antigravity"),
      driver: ProviderDriverKind.make("antigravity"),
      auth: { status: "authenticated", email: "gamma@example.com" },
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "gemini-weekly",
            kind: "weekly",
            label: "Gemini Models · Weekly",
            usedPercent: 30,
            resetsAt: "2026-10-30T20:30:00.000Z",
          },
          {
            id: "gemini-5h",
            kind: "session",
            label: "Gemini Models · 5-hour",
            usedPercent: 10,
            resetsAt: "2026-10-28T23:00:00.000Z",
          },
          {
            id: "3p-5h",
            kind: "session",
            label: "Claude and GPT models · 5-hour",
            usedPercent: 0,
          },
        ],
      },
    } as unknown as ServerProvider;
    const { accounts } = usage({ providers: [antigravity] });

    expect(accounts.map((account) => [account.provider, account.identity])).toEqual([
      ["Antigravity", "gamma@example.com"],
    ]);
    expect(bars(accounts[0]!.windows)).toEqual([
      ["Gemini Models · 5-hour", 90],
      ["Gemini Models · Weekly", 70],
    ]);
  });

  it("lists nothing when no account reports usage", () => {
    expect(usage({ sources: [{ ...hub, accounts: [hub.accounts[2]!] }] })).toEqual({
      pools: [],
      accounts: [],
    });
  });
});
