import { describe, it, expect, beforeEach, vi } from "vitest";
import type { ContainerCreateSpec, DockerEngine, DockerSnapshot } from "../types/docker";

const { service } = vi.hoisted(() => ({
  service: {
    snapshot: vi.fn(),
    containerAction: vi.fn(),
    containerLogs: vi.fn(),
    createContainer: vi.fn(),
    previewContainer: vi.fn(),
    updateContainer: vi.fn(),
    renameContainer: vi.fn(),
    createVolume: vi.fn(),
    createNetwork: vi.fn(),
    pruneSystem: vi.fn(),
    composeAction: vi.fn(),
    composeSave: vi.fn(),
    composeDelete: vi.fn(),
    removeImage: vi.fn(),
    pruneImages: vi.fn(),
    removeVolume: vi.fn(),
    pruneVolumes: vi.fn(),
    removeNetwork: vi.fn(),
  },
}));

vi.mock("../services/dockerService", () => ({
  dockerService: service,
  normalizeDockerError: (error: unknown) =>
    typeof error === "string"
      ? { kind: "commandFailed", message: error }
      : (error as { kind: string; message: string }),
}));

import { useDockerStore } from "./dockerStore";

const ubuntuEngine: DockerEngine = {
  distro: "Ubuntu",
  available: true,
  serverVersion: "29.10.2",
  error: null,
};

function resetStore() {
  useDockerStore.setState({
    distro: null,
    engine: null,
    tab: "containers",
    containers: [],
    images: [],
    volumes: [],
    networks: [],
    composeProjects: [],
    snapshotErrors: [],
    loading: false,
    error: null,
    errorOrigin: null,
    pendingAction: null,
    pendingOwner: 0,
    refreshInFlightToken: 0,
  });
}

describe("dockerStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetStore();
    service.snapshot.mockResolvedValue({
      engine: ubuntuEngine,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    });
  });

  it("loads the engine status and every resource list from one snapshot", async () => {
    useDockerStore.setState({ distro: "Ubuntu" });
    await useDockerStore.getState().refresh();

    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
    expect(service.snapshot).toHaveBeenCalledTimes(1);

    const state = useDockerStore.getState();
    expect(state.engine?.available).toBe(true);
    expect(state.loading).toBe(false);
    expect(state.error).toBeNull();
  });

  it("merges a scoped snapshot without replacing lists it did not ask for", async () => {
    const oldContainer = { id: "c-old" } as unknown as DockerSnapshot["containers"][number];
    const oldImage = { id: "i-old" } as unknown as DockerSnapshot["images"][number];
    const oldVolume = { name: "v-old" } as unknown as DockerSnapshot["volumes"][number];
    const oldNetwork = { id: "n-old" } as unknown as DockerSnapshot["networks"][number];
    const newImage = { id: "i-new" } as unknown as DockerSnapshot["images"][number];
    const newContainer = { id: "c-new" } as unknown as DockerSnapshot["containers"][number];
    useDockerStore.setState({
      distro: "Ubuntu",
      engine: ubuntuEngine,
      containers: [oldContainer],
      images: [oldImage],
      volumes: [oldVolume],
      networks: [oldNetwork],
    });
    service.snapshot.mockResolvedValue({
      engine: ubuntuEngine,
      containers: [newContainer],
      images: [newImage],
      volumes: [],
      networks: [],
      errors: [],
    });

    await useDockerStore.getState().refresh({ silent: true, scope: "images" });

    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu", "images");
    const state = useDockerStore.getState();
    expect(state.images).toEqual([newImage]);
    // Image usage needs the container list, so the images scope reads and
    // replaces containers too; volumes/networks remain untouched.
    expect(state.containers).toEqual([newContainer]);
    expect(state.volumes).toEqual([oldVolume]);
    expect(state.networks).toEqual([oldNetwork]);
  });

  it("records an unavailable engine when the status probe rejects", async () => {
    const failure = { kind: "timeout" as const, message: "slow" };
    service.snapshot.mockRejectedValue(failure);
    useDockerStore.setState({ distro: "Ubuntu" });

    await useDockerStore.getState().refresh();

    const state = useDockerStore.getState();
    expect(state.error).toEqual(failure);
    expect(state.engine).toEqual({
      distro: "Ubuntu",
      available: false,
      serverVersion: null,
      error: failure,
    });
  });

  it("selectDistro only changes the selection; refresh loads it", async () => {
    useDockerStore.setState({ distro: "Other", engine: ubuntuEngine });

    useDockerStore.getState().selectDistro("Ubuntu");
    expect(useDockerStore.getState().distro).toBe("Ubuntu");
    expect(useDockerStore.getState().engine).toBeNull();
    expect(service.snapshot).not.toHaveBeenCalled();

    await useDockerStore.getState().refresh();
    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
    expect(useDockerStore.getState().engine?.available).toBe(true);
  });

  it("clears resources when the engine is unavailable", async () => {
    service.snapshot.mockResolvedValue({
      engine: {
        distro: "Ubuntu",
        available: false,
        serverVersion: null,
        error: { kind: "daemonUnavailable", message: "not running" },
      },
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    });
    useDockerStore.setState({
      distro: "Ubuntu",
      containers: [
        {
          id: "abc",
          name: "web",
          image: "nginx",
          state: "running",
          running: true,
          health: null,
          composeProject: null,
          composeService: null,
          ports: [],
        },
      ],
    });

    await useDockerStore.getState().refresh();

    const state = useDockerStore.getState();
    expect(state.engine?.available).toBe(false);
    expect(state.containers).toEqual([]);
    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
  });

  it("keeps saved compose stacks that have no containers yet", async () => {
    service.snapshot.mockResolvedValue({
      engine: ubuntuEngine,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      compose: { available: true, legacy: false, version: "2.29.1" },
      composeProjects: ["blog"],
      errors: [],
    });

    useDockerStore.setState({ distro: "Ubuntu" });
    await useDockerStore.getState().refresh();

    expect(useDockerStore.getState().composeProjects).toEqual(["blog"]);
  });

  it("keeps compose detection and saved files when the engine is down", async () => {
    // Both come from the filesystem, printed before the daemon is asked anything,
    // so the stack that would recover the engine stays listed and editable.
    service.snapshot.mockResolvedValue({
      engine: {
        distro: "Ubuntu",
        available: false,
        serverVersion: null,
        error: { kind: "daemonUnavailable", message: "not running" },
      },
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      compose: { available: true, legacy: false, version: null },
      composeProjects: ["blog"],
      errors: [],
    });
    useDockerStore.setState({ distro: "Ubuntu", composeProjects: ["stale"] });

    await useDockerStore.getState().refresh();

    const state = useDockerStore.getState();
    expect(state.engine?.available).toBe(false);
    expect(state.containers).toEqual([]);
    expect(state.compose.available).toBe(true);
    expect(state.composeProjects).toEqual(["blog"]);
  });

  it("rejects an action bound to a distro that is no longer active", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().removeVolume("Debian", "data");

    expect(ok).toBe(false);
    expect(service.removeVolume).not.toHaveBeenCalled();
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("runs the action against the bound distro and refreshes it", async () => {
    service.removeVolume.mockResolvedValue(undefined);
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().removeVolume("Ubuntu", "data");

    expect(ok).toBe(true);
    expect(service.removeVolume).toHaveBeenCalledWith("Ubuntu", "data");
    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
  });

  it("keeps an action failure as a classified error", async () => {
    service.pruneImages.mockRejectedValue({
      kind: "permissionDenied",
      message: "socket denied",
    });
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().pruneImages("Ubuntu");

    expect(ok).toBe(false);
    expect(useDockerStore.getState().error).toEqual({
      kind: "permissionDenied",
      message: "socket denied",
    });
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("ignores a stale refresh response after switching distro", async () => {
    const emptySnapshot = (engine: DockerEngine): DockerSnapshot => ({
      engine,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    });
    let resolveFirst!: (snapshot: DockerSnapshot) => void;
    service.snapshot
      .mockImplementationOnce(
        () =>
          new Promise<DockerSnapshot>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockResolvedValueOnce(emptySnapshot({ ...ubuntuEngine, distro: "Debian" }));

    const store = useDockerStore.getState();
    store.selectDistro("Ubuntu");
    const first = store.refresh();
    store.selectDistro("Debian");
    const second = store.refresh();

    resolveFirst(emptySnapshot(ubuntuEngine));
    await Promise.all([first, second]);

    const state = useDockerStore.getState();
    expect(state.engine?.distro).toBe("Debian");
    expect(state.engine?.serverVersion).toBe("29.10.2");
  });

  it("ignores re-selecting the active distro so an in-flight load completes", async () => {
    let resolveSnapshot!: (snapshot: DockerSnapshot) => void;
    service.snapshot.mockImplementationOnce(
      () =>
        new Promise<DockerSnapshot>((resolve) => {
          resolveSnapshot = resolve;
        }),
    );

    const store = useDockerStore.getState();
    store.selectDistro("Ubuntu");
    const pending = store.refresh();
    // The Docker window re-applies its initial target while the first load is
    // still running; this must not cancel the load or clear the engine state.
    store.selectDistro("Ubuntu");

    resolveSnapshot({
      engine: ubuntuEngine,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    });
    await pending;

    expect(useDockerStore.getState().engine?.available).toBe(true);
  });

  it("silent refresh updates data without the loading flag or clearing action errors", async () => {
    useDockerStore.setState({
      distro: "Ubuntu",
      error: { kind: "commandFailed", message: "boom" },
      errorOrigin: "action",
    });

    await useDockerStore.getState().refresh({ silent: true });

    const state = useDockerStore.getState();
    expect(state.engine?.available).toBe(true);
    expect(state.loading).toBe(false);
    expect(state.error?.message).toBe("boom");
  });

  it("silent refresh clears a previous refresh error on success", async () => {
    useDockerStore.setState({
      distro: "Ubuntu",
      error: { kind: "timeout", message: "slow" },
      errorOrigin: "refresh",
    });

    await useDockerStore.getState().refresh({ silent: true });

    expect(useDockerStore.getState().error).toBeNull();
  });

  it("switching distro releases a pending action bound to the old distro", async () => {
    let finish!: () => void;
    service.containerAction.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    service.removeNetwork.mockResolvedValue(undefined);
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const slow = useDockerStore.getState().containerAction("Ubuntu", "abc", "stop");
    expect(useDockerStore.getState().pendingAction).toBe("container:stop:abc");

    useDockerStore.getState().selectDistro("Debian");
    expect(useDockerStore.getState().pendingAction).toBeNull();

    // The new distro is not blocked by the action still winding down.
    const ok = await useDockerStore.getState().removeNetwork("Debian", "net1");
    expect(ok).toBe(true);

    finish();
    await slow;
    expect(useDockerStore.getState().distro).toBe("Debian");
  });

  it("silent refresh never supersedes a refresh that is still running", async () => {
    let resolveSnapshot!: (snapshot: DockerSnapshot) => void;
    service.snapshot.mockImplementationOnce(
      () =>
        new Promise<DockerSnapshot>((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    useDockerStore.setState({ distro: "Ubuntu" });

    const pending = useDockerStore.getState().refresh();
    expect(useDockerStore.getState().refreshInFlightToken).not.toBe(0);

    // Timer / focus / visibility refreshes all go through the silent path and
    // must be skipped while the first refresh is still in flight.
    await useDockerStore.getState().refresh({ silent: true });
    expect(service.snapshot).toHaveBeenCalledTimes(1);

    resolveSnapshot({
      engine: ubuntuEngine,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      errors: [],
    });
    await pending;
    expect(useDockerStore.getState().engine?.available).toBe(true);
    expect(useDockerStore.getState().refreshInFlightToken).toBe(0);

    // Once idle, the next silent refresh runs normally.
    await useDockerStore.getState().refresh({ silent: true });
    expect(service.snapshot).toHaveBeenCalledTimes(2);
  });

  it("a finishing action only clears its own pending flag across distros", async () => {
    let finishUbuntu!: () => void;
    let finishDebian!: () => void;
    service.containerAction
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishUbuntu = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishDebian = resolve;
          }),
      );
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    // Same action key on both distros is the collision case.
    const ubuntu = useDockerStore.getState().containerAction("Ubuntu", "abc", "stop");
    expect(useDockerStore.getState().pendingAction).toBe("container:stop:abc");

    useDockerStore.getState().selectDistro("Debian");
    const debian = useDockerStore.getState().containerAction("Debian", "abc", "stop");

    finishUbuntu();
    await ubuntu;
    // Ubuntu finishing must not unlock Debian's still-running action.
    expect(useDockerStore.getState().pendingAction).toBe("container:stop:abc");

    finishDebian();
    await debian;
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });
  it("keeps the lists that answered when a single list fails", async () => {
    service.snapshot.mockResolvedValue({
      engine: ubuntuEngine,
      containers: [
        {
          id: "abc",
          name: "web",
          image: "nginx",
          state: "running",
          running: true,
          health: null,
          composeProject: null,
          composeService: null,
          ports: [],
        },
      ],
      images: [],
      volumes: [],
      networks: [],
      errors: [
        { kind: "commandFailed", message: "could not read images in 'Ubuntu': plugin failed" },
      ],
    });
    useDockerStore.setState({ distro: "Ubuntu" });

    await useDockerStore.getState().refresh();

    const state = useDockerStore.getState();
    expect(state.containers).toHaveLength(1);
    expect(state.snapshotErrors).toHaveLength(1);
    // A partial snapshot is not a failed refresh: the page keeps its data.
    expect(state.error).toBeNull();
  });

  it("clears per-list warnings once every list answers again", async () => {
    useDockerStore.setState({
      distro: "Ubuntu",
      snapshotErrors: [{ kind: "commandFailed", message: "could not read volumes in 'Ubuntu'" }],
    });
    service.snapshot.mockResolvedValueOnce({
      engine: ubuntuEngine,
      containers: [],
      images: [],
      volumes: [],
      networks: [],
      errors: [
        { kind: "commandFailed", message: "could not read volumes in 'Ubuntu': plugin failed" },
      ],
    });

    await useDockerStore.getState().refresh({ silent: true });
    expect(useDockerStore.getState().snapshotErrors).toHaveLength(1);

    // beforeEach installs a clean snapshot, so the next refresh is complete.
    await useDockerStore.getState().refresh({ silent: true });
    expect(useDockerStore.getState().snapshotErrors).toEqual([]);
  });

  const createSpec: ContainerCreateSpec = {
    image: "nginx:1.27",
    name: "web",
    ports: [],
    mounts: [],
    env: [],
    labels: [],
    networks: [],
    networkAliases: [],
    command: [],
    privileged: false,
    publishAll: false,
    pullAlways: false,
  };

  it("locks the page for a create and refreshes after it lands", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });
    let resolveCreate!: (id: string) => void;
    service.createContainer.mockImplementationOnce(
      () => new Promise<string>((resolve) => (resolveCreate = resolve)),
    );

    const pending = useDockerStore.getState().createContainer("Ubuntu", createSpec);
    expect(useDockerStore.getState().pendingAction).toBe("container:create");

    resolveCreate("deadbeef");
    expect(await pending).toBe(true);
    expect(service.createContainer).toHaveBeenCalledWith("Ubuntu", expect.objectContaining({ name: "web" }));
    // The new container must appear without another manual refresh.
    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("refuses a create aimed at a distro that is no longer selected", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });

    const ok = await useDockerStore.getState().createContainer("Debian", createSpec);

    expect(ok).toBe(false);
    expect(service.createContainer).not.toHaveBeenCalled();
  });

  it("updates container limits and picks up the refreshed snapshot", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });
    service.updateContainer.mockResolvedValueOnce(undefined);

    const ok = await useDockerStore.getState().updateContainer("Ubuntu", "abc123", { cpus: "1.5" });

    expect(ok).toBe(true);
    expect(service.updateContainer).toHaveBeenCalledWith("Ubuntu", "abc123", { cpus: "1.5" });
    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("creates a network and a volume through the action lock", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });
    service.createNetwork.mockResolvedValueOnce("net-id");
    service.createVolume.mockResolvedValueOnce("vol");

    expect(
      await useDockerStore.getState().createNetwork("Ubuntu", {
        name: "app-net",
        driver: "bridge",
        subnet: null,
        gateway: null,
        ipRange: null,
        internal: false,
        attachable: false,
        ipv6: false,
        labels: [],
      }),
    ).toBe(true);
    expect(await useDockerStore.getState().createVolume("Ubuntu", "data", "local", [])).toBe(true);
    expect(service.createNetwork).toHaveBeenCalledWith("Ubuntu", expect.objectContaining({ name: "app-net" }));
    expect(service.createVolume).toHaveBeenCalledWith("Ubuntu", "data", "local", []);
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("runs compose actions and validates saves through the same lock", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });
    service.composeAction.mockResolvedValueOnce("started");
    service.composeSave.mockResolvedValueOnce(undefined);

    expect(await useDockerStore.getState().composeAction("Ubuntu", "site", "up", false)).toBe(true);
    expect(service.composeAction).toHaveBeenCalledWith("Ubuntu", "site", "up", false, false);
    expect(await useDockerStore.getState().composeSave("Ubuntu", "site", "services: {}", false)).toBe(true);
    expect(service.composeSave).toHaveBeenCalledWith("Ubuntu", "site", "services: {}", false);
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });

  it("runs batch actions sequentially and reports partial failures", async () => {
    useDockerStore.setState({ distro: "Ubuntu", engine: ubuntuEngine });
    service.containerAction
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce({ kind: "commandFailed", message: "boom" });

    const result = await useDockerStore
      .getState()
      .containerBatchAction("Ubuntu", ["a", "b"], "pause");

    expect(result).toEqual({ succeeded: 1, failed: 1 });
    expect(service.containerAction).toHaveBeenNthCalledWith(1, "Ubuntu", "a", "pause");
    expect(service.containerAction).toHaveBeenNthCalledWith(2, "Ubuntu", "b", "pause");
    expect(service.snapshot).toHaveBeenCalledWith("Ubuntu");
    expect(useDockerStore.getState().pendingAction).toBeNull();
  });
});
