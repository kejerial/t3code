import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CALM_HOST_PRESSURE,
  type HostPressure,
  type HostResourcesSnapshot,
} from "@t3tools/contracts/resourceTelemetry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarMenu, SidebarProvider } from "../ui/sidebar";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { readonly threadHandoffBlocked?: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  resources: new Map<string, HostResourcesSnapshot>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
  shell: null as object | null,
  openHandoff: vi.fn(),
}));
vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  const mockHostResourcesById = Atom.family((environmentId: string) =>
    Atom.make(() => {
      const snapshot = state.resources.get(environmentId);
      return snapshot ? AsyncResult.success(snapshot) : AsyncResult.initial(true);
    }),
  );
  const mockHostResources = ({ environmentId }: { readonly environmentId: string }) =>
    mockHostResourcesById(environmentId);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      hostResources: mockHostResources,
      liveHostResources: mockHostResources,
    },
  };
});
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useQuietThreadShell: (ref: unknown) => (ref === null ? null : state.shell),
}));
vi.mock("../../state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  const canMove = Atom.make(true);
  return { canMoveThreadsAtom: () => canMove, openThreadHandoffDialog: state.openHandoff };
});
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.disconnected = new Set(disconnected);
  state.resources = new Map();
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label, capabilities: { threadHandoffBlocked: true } },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

const warning = (
  <SidebarMenu>
    <SidebarHostPressureWarning />
  </SidebarMenu>
);

const idleShell = {
  title: "Big build",
  handoff: null,
  runtime: null,
  archivedAt: null,
  pendingBackgroundTasks: [],
};

describe("SidebarHostPressureWarning", () => {
  it("names the strained machine on the icon and in the details", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups is low on memory" });
    expect(trigger.element().textContent).toBe("");
    await trigger.click();
    await expect
      .element(page.getByRole("heading", { name: "cups is low on memory" }))
      .toBeVisible();
    await expect.element(page.getByRole("group", { name: "Dismiss notice" })).toBeVisible();
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "cups is overloaded" });
    await trigger.click();
    await page.getByRole("button", { name: "Until it clears" }).click();
    await expect.element(trigger).not.toBeInTheDocument();

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(<SidebarProvider key="returned">{warning}</SidebarProvider>);
    await expect.element(trigger).toBeVisible();
  });

  it("offers to move an idle heavy thread to another machine", async () => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, source: {} };
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await page.getByRole("button", { name: "Move", exact: true }).click();
    expect(state.openHandoff).toHaveBeenCalledWith({
      environmentId: "cups",
      threadId: "cups-thread",
    });
  });

  it.each([
    ["a follow-up is held after Stop", { source: { handoffBlocked: true } }, true],
    [
      "a subagent still works after the turn",
      { source: {}, pendingBackgroundTasks: [{ kind: "subagent" }] },
      true,
    ],
    // An older host hides a held follow-up and never sends `handoffBlocked`.
    ["the host does not report what blocks a move", { source: {} }, false],
  ])("does not offer Move while %s, which the server refuses", async (_, blocked, reports) => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, ...blocked };
    setup({ cups: { memory: "severe" } });
    const machine = state.configs.get("cups")!;
    state.configs.set("cups", {
      ...machine,
      environment: { ...machine.environment, capabilities: { threadHandoffBlocked: reports } },
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Move", exact: true }))
      .not.toBeInTheDocument();
  });

  it("always shows a memory button when calm and lists live machine stats and top sources", async () => {
    using _shell = { [Symbol.dispose]: () => (state.shell = null) };
    state.shell = { ...idleShell, source: {} };
    setup({ cups: {} });
    state.resources.set("cups", {
      sampledAt: 1,
      cpuUtilization: 0.19,
      cpuCount: 8,
      availableMemoryBytes: 8 * 1024 ** 3,
      totalMemoryBytes: 32 * 1024 ** 3,
      diskFreeBytes: 612 * 1024 ** 3,
      diskTotalBytes: 994 * 1024 ** 3,
      agentMemory: {
        totalBytes: 3 * 1024 ** 3,
        agentCount: 2,
        topAgents: [
          {
            threadId: ThreadId.make("cups-thread"),
            agent: "claude",
            memoryBytes: 2 * 1024 ** 3,
            cpuCores: null,
          },
          {
            threadId: null,
            agent: "codex",
            memoryBytes: 1 * 1024 ** 3,
            cpuCores: null,
          },
        ],
      },
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    const trigger = screen.getByRole("button", { name: "Memory usage" });
    await expect.element(trigger).toBeVisible();
    await trigger.click();
    await expect.element(page.getByRole("heading", { name: "cups memory" })).toBeVisible();
    await expect.element(page.getByText("Machine", { exact: true })).toBeVisible();
    await expect.element(page.getByText("19%", { exact: true })).toBeVisible();
    await expect.element(page.getByText("24.0 GB / 32.0 GB", { exact: true })).toBeVisible();
    await expect.element(page.getByText("382 GB / 994 GB", { exact: true })).toBeVisible();
    await expect.element(page.getByText(/Sessions use 3\.00 GB/)).toBeVisible();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect.element(page.getByText("codex (shared)")).toBeVisible();
  });

  it("shows host machine stats with pressure tones when strained", async () => {
    setup({ cups: { memory: "severe", cpu: "elevated" } });
    state.resources.set("cups", {
      sampledAt: 1,
      cpuUtilization: 0.85,
      cpuCount: 8,
      availableMemoryBytes: 2 * 1024 ** 3,
      totalMemoryBytes: 24 * 1024 ** 3,
      diskFreeBytes: 400 * 1024 ** 3,
      diskTotalBytes: 1000 * 1024 ** 3,
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Machine", { exact: true })).toBeVisible();
    await expect.element(page.getByText("85%", { exact: true })).toBeVisible();
    await expect.element(page.getByText("22.0 GB / 24.0 GB", { exact: true })).toBeVisible();
    await expect.element(page.getByText("600 GB / 1000 GB", { exact: true })).toBeVisible();
    const cpuBar = document.querySelector('[aria-label="CPU: 85%"] [data-tone]');
    const memoryBar = document.querySelector(
      '[aria-label="Memory: 22.0 GB / 24.0 GB"] [data-tone]',
    );
    expect(cpuBar?.getAttribute("data-tone")).toBe("warning");
    expect(memoryBar?.getAttribute("data-tone")).toBe("error");
  });

  it("shows machine stats for multiple connected machines and handles unavailable readings", async () => {
    setup({ cups: {}, nucbox: {} });
    state.resources.set("cups", {
      sampledAt: 1,
      cpuUtilization: 0.42,
      cpuCount: 8,
      availableMemoryBytes: 10 * 1024 ** 3,
      totalMemoryBytes: 16 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3,
      diskTotalBytes: 500 * 1024 ** 3,
    });
    state.resources.set("nucbox", {
      sampledAt: 1,
      cpuUtilization: null,
      cpuCount: 4,
      availableMemoryBytes: 4 * 1024 ** 3,
      totalMemoryBytes: 8 * 1024 ** 3,
    });
    await using screen = await render(<SidebarProvider>{warning}</SidebarProvider>);
    await screen.getByRole("button", { name: "Memory usage" }).click();
    await expect.element(page.getByRole("heading", { name: "Memory usage" })).toBeVisible();
    await expect.element(page.getByText("42%", { exact: true })).toBeVisible();
    await expect.element(page.getByText("6.00 GB / 16.0 GB", { exact: true })).toBeVisible();
    await expect.element(page.getByText("300 GB / 500 GB", { exact: true })).toBeVisible();
    await expect.element(page.getByText("Unavailable", { exact: true })).toBeVisible();
    await expect.element(page.getByText("4.00 GB / 8.00 GB", { exact: true })).toBeVisible();
  });
});
