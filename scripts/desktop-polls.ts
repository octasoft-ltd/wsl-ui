export type Scenario = "several" | "one" | "none" | "tray" | "timeout" | "unavailable";

interface FailureEvidence {
  timeoutObserved?: boolean;
  preflightFailed?: boolean;
}

/** Count WebView2 resource timing paths for one settled sample. */
export function desktopPolls(scenario: Scenario, seconds: number, requests: string[], evidence: FailureEvidence = {}) {
  const count = (path: string) => requests.filter((request) => request === path).length;
  // Both ends of the interval must be visible even when polling is suspended.
  if (count("/is_mock_mode_cmd") !== 2) {
    throw new Error(`Missing WebView2 IPC timing probe in ${scenario}`);
  }
  // Path counts cannot tell a successful poll from a timeout or a stalled
  // startup from a completed, failed preflight.
  if (scenario === "unavailable" && !evidence.preflightFailed) {
    throw new Error("The unavailable sample did not confirm a failed preflight");
  }
  if (scenario === "timeout" && seconds >= 65 && !evidence.timeoutObserved) {
    throw new Error("No list timeout was observed during the full timeout sample");
  }
  const polls = {
    list: count("/list_distributions"),
    resources: count("/get_resource_stats"),
    health: count("/get_wsl_health"),
    configChecks: count("/check_wsl_config_pending"),
  };
  for (const [name, calls] of Object.entries(polls)) {
    const suspended = scenario === "tray" || scenario === "unavailable"
      || (scenario === "none" && name === "resources");
    if (suspended && calls > 0) throw new Error(`Unexpected ${name} polling in ${scenario}`);
    // A full sample covers the minute-long config interval. Even short
    // smoke runs should see the five-second resource timer on active cards.
    const fullInterval = seconds >= 65 || (name === "resources" && scenario !== "timeout");
    if (!suspended && fullInterval && calls === 0) {
      throw new Error(`Missing ${name} polling in ${scenario}`);
    }
  }
  return polls;
}
