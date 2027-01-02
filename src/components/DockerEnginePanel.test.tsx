import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { dockerService } from "../services/dockerService";
import { useDockerStore } from "../store/dockerStore";
import { useDockerEngineDraftStore } from "../store/dockerEngineDraftStore";
import { useSettingsStore } from "../store/settingsStore";
import { DEFAULT_SETTINGS } from "../types/settings";
import { DEFAULT_POLLING_INTERVALS } from "../types/polling";
import type { DockerDiskUsage } from "../types/docker";
import { DockerEnginePanel } from "./DockerEnginePanel";

vi.mock("../services/dockerService", () => ({
  dockerService: {
    engineConfigGet: vi.fn(),
    engineConfigSave: vi.fn(),
    engineRestart: vi.fn(),
    registryLogin: vi.fn(),
    systemDf: vi.fn(),
    pruneSystem: vi.fn(),
    startPruneTarget: vi.fn(),
  },
  normalizeDockerError: (error: unknown) => error,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  // The panel awaits its own copy; this handle is only driven by the test, so an
  // intentional rejection must not surface as an unhandled one.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

/** Let queued microtasks and the awaited `then` callbacks run. */
async function flush() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Switch to the JSON view, where the document text is visible verbatim. */
async function editor(): Promise<HTMLTextAreaElement> {
  fireEvent.click(await screen.findByTestId("docker-engine-mode-json"));
  return (await screen.findByTestId("docker-engine-config-editor")) as HTMLTextAreaElement;
}

describe("DockerEnginePanel form view", () => {
  beforeEach(() => {
    useDockerEngineDraftStore.getState().clear();
    vi.mocked(dockerService.engineConfigGet).mockReset();
    vi.mocked(dockerService.engineConfigSave).mockReset();
  });

  // The complaint this replaces: one click rewrote the whole document, so a working
  // configuration had to be typed again.
  it("keeps every setting the form does not model when another field is edited", async () => {
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue(
      '{"registry-mirrors":["https://mirror.example.cn"],"iptables":false,"live-restore":true}\n',
    );
    vi.mocked(dockerService.engineConfigSave).mockResolvedValue(undefined);

    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    // The existing mirror is shown, not blanked.
    expect(await screen.findByDisplayValue("https://mirror.example.cn")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Data root"), { target: { value: "/mnt/docker" } });
    fireEvent.click(screen.getByTestId("docker-engine-config-save"));

    await waitFor(() => expect(dockerService.engineConfigSave).toHaveBeenCalledTimes(1));
    const written = vi.mocked(dockerService.engineConfigSave).mock.calls[0][1];
    expect(JSON.parse(written)).toEqual({
      "registry-mirrors": ["https://mirror.example.cn"],
      iptables: false,
      "live-restore": true,
      "data-root": "/mnt/docker",
    });
  });

  it("falls back to the JSON view when the file is not valid JSON", async () => {
    // Previously the preset button quietly did nothing, which read as a broken UI.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue("{ mirrors: ");
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    expect(await screen.findByText(/not valid JSON/)).toBeInTheDocument();
    expect(screen.getByTestId("docker-engine-config-editor")).toBeInTheDocument();
  });

  it("carries an edit made in the JSON view into the form", async () => {
    // The form is built from its parsed model. Editing the text updated the text and the
    // parent's copy but not that model, so switching back to the form showed the file as
    // it was before the edit — and the next field change saved that stale model, which
    // silently threw the JSON edit away.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"data-root":"/var/lib/docker"}\n');
    vi.mocked(dockerService.engineConfigSave).mockResolvedValue(undefined);
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    fireEvent.change(await editor(), {
      target: { value: '{"data-root":"/srv/docker","dns":["1.1.1.1"]}' },
    });
    fireEvent.click(screen.getByTestId("docker-engine-mode-form"));

    expect(screen.getByLabelText("Data root")).toHaveValue("/srv/docker");
    expect(screen.getByDisplayValue("1.1.1.1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("docker-engine-config-save"));
    await waitFor(() => expect(dockerService.engineConfigSave).toHaveBeenCalledTimes(1));
    expect(JSON.parse(vi.mocked(dockerService.engineConfigSave).mock.calls[0][1])).toEqual({
      "data-root": "/srv/docker",
      dns: ["1.1.1.1"],
    });
  });

  it("keeps the text view when the edited JSON no longer parses", async () => {
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"data-root":"/var/lib/docker"}\n');
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    fireEvent.change(await editor(), { target: { value: '{"data-root": ' } });

    // The form is not shown for a file it cannot read back: no fields built from the last
    // good parse, just the message and the text.
    expect(await screen.findByTestId("docker-engine-invalid")).toBeInTheDocument();
    expect(screen.queryByLabelText("Data root")).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId("docker-engine-config-editor"), {
      target: { value: '{"data-root":"/srv/docker"}' },
    });
    expect(screen.queryByTestId("docker-engine-invalid")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("docker-engine-mode-form"));
    expect(screen.getByLabelText("Data root")).toHaveValue("/srv/docker");
  });

  it("keeps the caret where the JSON turns invalid", async () => {
    // The unparseable case used to render its own textarea, so the first character that
    // broke the file swapped the element out from under the user: you could not type the
    // closing quote, because typing it moved you out of the field you were typing in.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"data-root":"/var/lib/docker"}\n');
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    const area = await editor();
    area.focus();
    fireEvent.change(area, { target: { value: '{"data-root": ' } });

    expect(document.activeElement).toBe(area);
    expect(area).toHaveValue('{"data-root": ');
    expect(screen.getByTestId("docker-engine-invalid")).toBeInTheDocument();
  });

  it("will not offer to edit a value it cannot model", async () => {
    // `"dns": 5` is kept verbatim, so the list beside it could only ever ignore what was
    // typed into it — a save that reported success without doing the repair.
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue('{"dns": 5}\n');
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    expect(await screen.findByTestId("docker-engine-preserved")).toHaveTextContent("dns");
    expect(screen.getByTestId("docker-list-dns-draft")).toBeDisabled();
    expect(screen.getByTestId("docker-list-dns-add")).toBeDisabled();
  });

  it("keeps Save disabled when the first read of daemon.json fails", async () => {
    vi.mocked(dockerService.engineConfigGet).mockRejectedValue({
      kind: "commandFailed",
      message: "reading daemon.json timed out",
    });
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    expect(await screen.findByText("reading daemon.json timed out")).toBeInTheDocument();
    expect(screen.getByTestId("docker-engine-config-save")).toBeDisabled();
    expect(await editor()).toBeDisabled();
    // Even a direct click cannot write an empty draft over the unread file.
    fireEvent.click(screen.getByTestId("docker-engine-config-save"));
    expect(dockerService.engineConfigSave).not.toHaveBeenCalled();
  });

  it("keeps an unsaved daemon.json draft when the panel remounts", async () => {
    vi.mocked(dockerService.engineConfigGet)
      .mockResolvedValueOnce('{"data-root":"/var/lib/docker"}\n')
      .mockResolvedValueOnce('{"data-root":"/fresh-from-disk"}\n');
    const first = render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    fireEvent.change(await editor(), {
      target: { value: '{"data-root":"/srv/my-unsaved-draft"}' },
    });
    first.unmount();

    // This is what happens when Docker becomes ready during recovery, or the user leaves
    // the Engine tab and comes back: a new panel mount for the same distribution.
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    expect(await editor()).toHaveValue('{"data-root":"/srv/my-unsaved-draft"}');
    expect(dockerService.engineConfigGet).toHaveBeenCalledTimes(1);
    expect(dockerService.engineConfigGet).toHaveBeenCalledWith("Ubuntu");
  });

  it("does not let an older save overwrite edits made while it was in flight", async () => {
    let finishFirstSave: () => void = () => undefined;
    vi.mocked(dockerService.engineConfigGet).mockResolvedValueOnce(
      '{"data-root":"/var/lib/docker"}\n',
    );
    vi.mocked(dockerService.engineConfigSave)
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirstSave = resolve;
          }),
      )
      .mockResolvedValueOnce(undefined);
    const first = render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);

    fireEvent.change(await editor(), {
      target: { value: '{"data-root":"/srv/first-save"}' },
    });
    fireEvent.click(screen.getByTestId("docker-engine-config-save"));
    await waitFor(() => expect(dockerService.engineConfigSave).toHaveBeenCalledTimes(1));
    first.unmount();

    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    fireEvent.change(await editor(), {
      target: { value: '{"data-root":"/srv/newer-edit"}' },
    });

    await act(async () => {
      finishFirstSave();
      await Promise.resolve();
    });
    expect(await editor()).toHaveValue('{"data-root":"/srv/newer-edit"}');

    // The newer text is still what the next explicit save sends.
    fireEvent.click(screen.getByTestId("docker-engine-config-save"));
    await waitFor(() => expect(dockerService.engineConfigSave).toHaveBeenCalledTimes(2));
    expect(vi.mocked(dockerService.engineConfigSave).mock.calls[1][1]).toBe(
      '{"data-root":"/srv/newer-edit"}',
    );
  });
});

describe("DockerEnginePanel disk usage", () => {
  const usage: DockerDiskUsage = { entries: [], totalSize: 1024, totalReclaimable: 0 };

  beforeEach(() => {
    vi.useFakeTimers();
    useDockerEngineDraftStore.getState().clear();
    vi.mocked(dockerService.systemDf).mockReset();
    vi.mocked(dockerService.engineConfigGet).mockReset();
    useDockerStore.setState({ engine: { distro: "Ubuntu", available: true, serverVersion: "27.1.1", error: null } });
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        pollingEnabled: true,
        pollingIntervals: { ...DEFAULT_POLLING_INTERVALS },
      },
    });
  });

  // RTL's `waitFor` cannot drive a faked clock, so the mount effects are flushed by hand
  // instead: one pass of microtasks is all a resolved `systemDf` needs.
  async function mountPanel() {
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue("{}\n");
    vi.mocked(dockerService.systemDf).mockResolvedValue(usage);
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    await act(async () => {
      await Promise.resolve();
    });
  }

  afterEach(() => {
    vi.useRealTimers();
    useDockerStore.setState({ engine: null });
  });

  // The complaint: the disk figures stayed whatever `df` said when the tab was opened,
  // so after removing an image the card kept reporting the old size until you clicked.
  it("reads disk usage without being asked", async () => {
    await mountPanel();
    expect(dockerService.systemDf).toHaveBeenCalledWith("Ubuntu");
  });

  it("refreshes disk usage on the configured cadence", async () => {
    await mountPanel();
    const initial = vi.mocked(dockerService.systemDf).mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    // `df` walks every layer, so it refreshes at half the snapshot rate: not yet.
    expect(vi.mocked(dockerService.systemDf).mock.calls.length).toBe(initial);
    await act(async () => {
      vi.advanceTimersByTime(30_000);
      await Promise.resolve();
    });
    expect(vi.mocked(dockerService.systemDf).mock.calls.length).toBe(initial + 1);
  });

  it("follows the interval the user chose", async () => {
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        pollingEnabled: true,
        pollingIntervals: { ...DEFAULT_POLLING_INTERVALS, docker: 5_000 },
      },
    });
    await mountPanel();
    const initial = vi.mocked(dockerService.systemDf).mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10_000);
      await Promise.resolve();
    });
    expect(vi.mocked(dockerService.systemDf).mock.calls.length).toBe(initial + 1);
  });

  it("does not poll disk usage when auto-refresh is off", async () => {
    useSettingsStore.setState({
      settings: { ...DEFAULT_SETTINGS, pollingEnabled: false, pollingIntervals: { ...DEFAULT_POLLING_INTERVALS } },
    });
    await mountPanel();
    const calls = vi.mocked(dockerService.systemDf).mock.calls.length;
    await act(async () => {
      vi.advanceTimersByTime(10 * 60_000);
      await Promise.resolve();
    });
    expect(vi.mocked(dockerService.systemDf).mock.calls.length).toBe(calls);
  });

  it("leaves the engine alone when it is not answering", async () => {
    // An unavailable engine has no layers to measure; the auto read would only add an
    // error box to the recovery panel the user is trying to use.
    useDockerStore.setState({ engine: { distro: "Ubuntu", available: false, serverVersion: null, error: null } });
    await mountPanel();
    expect(dockerService.engineConfigGet).toHaveBeenCalledWith("Ubuntu");
    expect(dockerService.systemDf).not.toHaveBeenCalled();
  });

  it("does not flicker the loading state under automatic refresh", async () => {
    await mountPanel();
    const spinnersBefore = document.querySelectorAll(".animate-spin").length;
    let pending: (value: DockerDiskUsage) => void = () => undefined;
    vi.mocked(dockerService.systemDf).mockImplementation(
      () => new Promise((resolve) => { pending = resolve; }),
    );
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    // The refresh is in flight; the figures on screen stay visible rather than being
    // replaced by a spinner.
    expect(document.querySelectorAll(".animate-spin").length).toBe(spinnersBefore);
    await act(async () => {
      pending(usage);
      await Promise.resolve();
    });
  });

  it("does not stack disk reads while one is running", async () => {
    // `df` walks every layer and can outlive the tick. Queueing each tick behind the last
    // would turn a slow engine into a permanent backlog of expensive reads.
    let finish: (value: DockerDiskUsage) => void = () => undefined;
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue("{}\n");
    vi.mocked(dockerService.systemDf)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValue(usage);
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(dockerService.systemDf).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(dockerService.systemDf).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish(usage);
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(60_000);
      await Promise.resolve();
    });
    expect(dockerService.systemDf).toHaveBeenCalledTimes(2);
  });

  it("keeps the newest figures when disk replies land out of order", async () => {
    // The generation check only separates distributions; within one, two reads can be in
    // flight (a tick and a click, or the read after a prune), and the slower one must not
    // be allowed to answer last and overwrite the figures that arrived after it.
    const older = deferred<DockerDiskUsage>();
    const newer = deferred<DockerDiskUsage>();
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue("{}\n");
    vi.mocked(dockerService.systemDf)
      .mockReturnValueOnce(older.promise)
      .mockReturnValueOnce(newer.promise);
    render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    await act(async () => {
      await Promise.resolve();
    });

    fireEvent.click(screen.getByTestId("docker-disk-refresh"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(dockerService.systemDf).toHaveBeenCalledTimes(2);

    await act(async () => {
      newer.resolve({
        entries: [{ kind: "buildCache", total: 3, active: 0, size: 10, reclaimable: 10 }],
        totalSize: 10,
        totalReclaimable: 10,
      });
      await Promise.resolve();
    });
    await act(async () => {
      older.resolve(usage);
      await Promise.resolve();
    });

    const card = screen.getByTestId("docker-disk-usage");
    expect(within(card).getAllByText("Build cache").length).toBeGreaterThan(0);
  });
});

describe("DockerEnginePanel typed disk cleanup", () => {
  beforeEach(() => {
    vi.useRealTimers();
    useDockerEngineDraftStore.getState().clear();
    vi.mocked(dockerService.engineConfigGet).mockReset();
    vi.mocked(dockerService.engineConfigGet).mockResolvedValue("{}\n");
    vi.mocked(dockerService.systemDf).mockReset();
    vi.mocked(dockerService.systemDf).mockResolvedValue({
      entries: [
        { kind: "containers", total: 2, active: 1, size: 100, reclaimable: 50 },
        { kind: "images", total: 1, active: 1, size: 100, reclaimable: 0 },
        { kind: "volumes", total: 0, active: 0, size: 0, reclaimable: 0 },
        { kind: "buildCache", total: 0, active: 0, size: 0, reclaimable: 0 },
      ],
      totalSize: 200,
      totalReclaimable: 50,
    });
    vi.mocked(dockerService.startPruneTarget).mockReset();
    useDockerStore.setState({
      distro: "Ubuntu",
      engine: { distro: "Ubuntu", available: true, serverVersion: "29.0", error: null },
      images: [],
      networks: [],
      volumes: [],
    });
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        pollingEnabled: false,
        pollingIntervals: { ...DEFAULT_POLLING_INTERVALS },
      },
    });
  });

  afterEach(() => {
    useDockerStore.setState({ engine: null });
  });

  it("requires the exact typed phrase before pruning a category", async () => {
    vi.mocked(dockerService.startPruneTarget).mockImplementation(
      async (_distro, _target, _session, onEvent) => {
        onEvent({ type: "done" });
      },
    );
    render(
      <DockerEnginePanel
        distro="Ubuntu"
        containers={[
          {
            id: "c1",
            name: "old",
            image: "alpine",
            state: "exited",
            running: false,
            health: null,
            composeProject: null,
            composeService: null,
            ports: [],
          },
        ]}
        busy={false}
      />,
    );

    fireEvent.click(await screen.findByTestId("docker-disk-prune-stoppedContainers"));
    expect(await screen.findByTestId("docker-disk-prune-dialog")).toBeInTheDocument();
    const confirm = screen.getByTestId("docker-disk-prune-confirm");
    expect(confirm).toBeDisabled();

    const phrase = screen.getByTestId("docker-disk-prune-phrase");
    fireEvent.change(phrase, { target: { value: "wrong" } });
    expect(confirm).toBeDisabled();
    fireEvent.change(phrase, { target: { value: "I agree" } });
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(dockerService.startPruneTarget).toHaveBeenCalledWith(
        "Ubuntu",
        "stoppedContainers",
        expect.any(Number),
        expect.any(Function),
      ),
    );
  });
});

describe("DockerEnginePanel distribution switch", () => {
  beforeEach(() => {
    useDockerEngineDraftStore.getState().clear();
    vi.mocked(dockerService.engineConfigGet).mockReset();
    vi.mocked(dockerService.systemDf).mockReset();
  });

  // The panel receives `distro` as a prop, so switching distributions does not
  // remount it. Without a generation check the slower reply for the old
  // distribution lands after the switch, and **Save** then writes that text into
  // the new distribution's /etc/docker/daemon.json.
  it("discards a daemon.json reply that belongs to the previous distribution", async () => {
    const stale = deferred<string>();
    vi.mocked(dockerService.engineConfigGet)
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce('{"data-root":"/var/lib/docker-b"}\n');

    const { rerender } = render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    await waitFor(() => expect(dockerService.engineConfigGet).toHaveBeenCalledWith("Ubuntu"));

    rerender(<DockerEnginePanel distro="Debian" containers={[]} busy={false} />);
    await waitFor(() => expect(dockerService.engineConfigGet).toHaveBeenCalledWith("Debian"));
    expect(await editor()).toHaveValue('{"data-root":"/var/lib/docker-b"}\n');

    stale.resolve('{"data-root":"/var/lib/docker-a"}\n');
    await flush();
    // The late answer must not reach the editor.
    expect(await editor()).toHaveValue('{"data-root":"/var/lib/docker-b"}\n');
  });

  it("drops an error from the previous distribution instead of showing it on the new one", async () => {
    const failing = deferred<never>();
    vi.mocked(dockerService.engineConfigGet)
      .mockReturnValueOnce(failing.promise)
      .mockResolvedValueOnce("{}\n");

    const { rerender } = render(<DockerEnginePanel distro="Ubuntu" containers={[]} busy={false} />);
    rerender(<DockerEnginePanel distro="Debian" containers={[]} busy={false} />);
    expect(await editor()).toHaveValue("{}\n");

    failing.reject({ kind: "permissionDenied", message: "old distro said no" });
    await flush();
    expect(screen.queryByText("old distro said no")).not.toBeInTheDocument();
    expect(await editor()).toHaveValue("{}\n");
  });
});
