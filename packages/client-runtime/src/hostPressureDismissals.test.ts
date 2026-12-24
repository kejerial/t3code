// oxlint-disable effecttsgo/global-date -- Tests exercise the local calendar's DST boundary.
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  CALM_HOST_PRESSURE,
  type HostPressure,
  severeHostPressureKinds,
} from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  hideHostPressure,
  shownHostPressureKinds,
  summarizeEnvironmentMemory,
} from "./hostPressureDismissals.ts";

const studio = EnvironmentId.make("studio");
const HOUR = 60 * 60 * 1000;
const machine = (overrides: Partial<HostPressure>) => {
  const pressure = { ...CALM_HOST_PRESSURE, ...overrides };
  return { environmentId: studio, pressure, kinds: severeHostPressureKinds(pressure) };
};

describe("host pressure dismissals", () => {
  it("hides until the problem clears, then shows its return", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + 48 * HOUR)).toEqual([]);

    const returned = machine({ cpu: "severe", severeSince: { cpu: 90_000 } });
    expect(shownHostPressureKinds(hidden, returned, 100_000)).toEqual(["cpu"]);
  });

  it("shows a timed hide again once its time passes", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "hour", 5_000);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + HOUR - 1)).toEqual([]);
    expect(shownHostPressureKinds(hidden, overloaded, 5_000 + HOUR)).toEqual(["cpu"]);
  });

  it("keeps Tomorrow on the next calendar day across Nuuk's spring DST gap", () => {
    vi.stubEnv("TZ", "America/Nuuk");
    try {
      const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
      const lateFriday = new Date(2026, 2, 27, 23, 30).getTime();
      const saturdayMorning = new Date(2026, 2, 28, 9).getTime();
      const hidden = hideHostPressure([], [overloaded], "tomorrow", lateFriday);
      expect(shownHostPressureKinds(hidden, overloaded, saturdayMorning - 1)).toEqual([]);
      expect(shownHostPressureKinds(hidden, overloaded, saturdayMorning)).toEqual(["cpu"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps showing a different problem on the same machine", () => {
    const overloaded = machine({ cpu: "severe", severeSince: { cpu: 1_000 } });
    const hidden = hideHostPressure([], [overloaded], "untilClear", 5_000);
    const alsoFull = machine({
      cpu: "severe",
      disk: "severe",
      severeSince: { cpu: 1_000, disk: 6_000 },
    });
    expect(shownHostPressureKinds(hidden, alsoFull, 7_000)).toEqual(["disk"]);
  });

  it("summarizes live agent memory across environments sorted heaviest first", () => {
    const laptop = EnvironmentId.make("laptop");
    const summary = summarizeEnvironmentMemory([
      {
        environmentId: studio,
        label: "Studio",
        loading: false,
        pressure: undefined,
        resources: {
          sampledAt: 1,
          cpuUtilization: 0.1,
          cpuCount: 8,
          availableMemoryBytes: 8_000,
          totalMemoryBytes: 16_000,
          agentMemory: {
            totalBytes: 500,
            agentCount: 1,
            topAgents: [
              { threadId: ThreadId.make("t1"), agent: "claude", memoryBytes: 500, cpuCores: null },
            ],
          },
        },
      },
      {
        environmentId: laptop,
        label: "Laptop",
        loading: false,
        pressure: undefined,
        resources: {
          sampledAt: 1,
          cpuUtilization: 0.2,
          cpuCount: 8,
          availableMemoryBytes: 4_000,
          totalMemoryBytes: 16_000,
          agentMemory: {
            totalBytes: 2_000,
            agentCount: 2,
            topAgents: [
              {
                threadId: ThreadId.make("t2"),
                agent: "claude",
                memoryBytes: 1_500,
                cpuCores: null,
              },
              { threadId: null, agent: "codex", memoryBytes: 500, cpuCores: null },
            ],
          },
        },
      },
    ]);

    expect(summary.totalSessionBytes).toBe(2_500);
    expect(summary.totalSessionCount).toBe(3);
    expect(summary.environments.map((entry) => entry.label)).toEqual(["Laptop", "Studio"]);
    expect(summary.environments[0]?.hostUsedBytes).toBe(12_000);
  });
});
