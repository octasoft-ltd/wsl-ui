import { describe, expect, it } from "vitest";
import { desktopPolls } from "../../scripts/desktop-polls";

const probe = "/is_mock_mode_cmd";
const active = [
  "/list_distributions", "/get_resource_stats", "/get_wsl_health", "/check_wsl_config_pending",
];

describe("desktop benchmark request counts", () => {
  it("counts real IPC paths, ignoring unrelated activity and log verbosity", () => {
    expect(desktopPolls("several", 65, [probe, ...active, "/get_resource_stats", "/get_settings", probe]))
      .toEqual({ list: 1, resources: 2, health: 1, configChecks: 1 });
  });

  it.each(["tray", "unavailable"] as const)("rejects missing endpoint probes while %s", (scenario) => {
    expect(() => desktopPolls(scenario, 5, [])).toThrow(/probe/i);
    expect(() => desktopPolls(scenario, 5, [probe])).toThrow(/probe/i);
    expect(desktopPolls(scenario, 5, [probe, probe], { preflightFailed: scenario === "unavailable" }))
      .toEqual({ list: 0, resources: 0, health: 0, configChecks: 0 });
  });

  it.each(active)("fails hidden polling and missing visible controls for %s", (command) => {
    expect(() => desktopPolls("tray", 65, [probe, command, probe])).toThrow();
    expect(() => desktopPolls("unavailable", 65, [probe, command, probe], { preflightFailed: true })).toThrow();
    const others = active.filter((path) => path !== command);
    expect(() => desktopPolls("several", 65, [probe, ...others, probe])).toThrow();
  });

  it("requires no resource polls when stopped and allows short runs before the config check", () => {
    expect(() => desktopPolls("none", 65, [probe, ...active, probe])).toThrow(/resources/);
    expect(desktopPolls("none", 65, [probe, active[0], active[2], active[3], probe]).resources).toBe(0);
    expect(desktopPolls("one", 5, [probe, active[1], probe]).resources).toBe(1);
    expect(() => desktopPolls("one", 5, [probe, probe])).toThrow(/resources/);
  });

  it("requires an actual list request during a full timeout sample", () => {
    expect(() => desktopPolls("timeout", 65, [probe, ...active.slice(1), probe], { timeoutObserved: true }))
      .toThrow(/list/);
  });

  it("rejects a healthy list poll presented as a full timeout sample", () => {
    const requests = [probe, ...active, probe];
    expect(() => desktopPolls("timeout", 65, requests, { timeoutObserved: false })).toThrow(/timeout/i);
    expect(desktopPolls("timeout", 65, requests, { timeoutObserved: true }).list).toBe(1);
    // A short smoke run can finish before the first scheduled list failure.
    expect(desktopPolls("timeout", 5, [probe, probe], { timeoutObserved: false }).list).toBe(0);
  });

  it("rejects an idle window whose preflight never failed", () => {
    expect(() => desktopPolls("unavailable", 65, [probe, probe], { preflightFailed: false }))
      .toThrow(/preflight/i);
    expect(() => desktopPolls("unavailable", 5, [probe, probe])).toThrow(/preflight/i);
  });
});
