import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { dockerService } from "../services/dockerService";
import { useDockerStatsStore } from "../store/dockerStatsStore";
import type { DockerContainer, DockerContainerDetail } from "../types/docker";
import { DockerContainerDetailDialog } from "./DockerContainerDetailDialog";

vi.mock("../services/dockerService", () => ({
  dockerService: { containerDetails: vi.fn() },
  normalizeDockerError: (error: unknown) => error,
}));

const container: DockerContainer = {
  id: "c1",
  name: "web",
  image: "nginx:1.27",
  imageId: "sha256:image1",
  state: "running",
  running: true,
  health: "healthy",
  composeProject: "site",
  composeService: "web",
  ports: [{ containerPort: "80/tcp", hostIp: "127.0.0.1", hostPort: "8080" }],
};

const detail: DockerContainerDetail = {
  id: "c1",
  name: "web",
  image: "nginx:1.27",
  imageId: "sha256:image1",
  created: "2026-01-01T00:00:00Z",
  command: "nginx -g 'daemon off;'",
  restartPolicy: "unless-stopped",
  state: "running",
  running: true,
  health: "healthy",
  ports: [{ containerPort: "80/tcp", hostIp: "127.0.0.1", hostPort: "8080" }],
  mounts: [
    { kind: "volume", name: "site_data", source: "/srv/data", destination: "/data", readOnly: false },
  ],
  networks: [
    {
      name: "frontend",
      ipv4Address: "172.18.0.2",
      ipv6Address: "",
      gateway: "172.18.0.1",
      macAddress: "02:42:ac:12:00:02",
      aliases: ["web", "site-web-1"],
    },
  ],
  environment: [{ key: "PATH", value: "/usr/local/bin:/usr/bin" }],
  processes: [
    { pid: 1, user: "root", cpu: "0.5", memory: "1.2", elapsed: "10:00", command: "nginx -g daemon off;" },
  ],
};

describe("DockerContainerDetailDialog", () => {
  beforeEach(() => {
    vi.mocked(dockerService.containerDetails).mockReset();
    useDockerStatsStore.setState({
      samples: {
        c1: {
          id: "c1",
          name: "web",
          cpuPercent: 1.5,
          memoryUsed: 1024,
          memoryLimit: 2048,
          memoryPercent: 50,
          networkRx: 1000,
          networkTx: 2000,
          blockRead: 3000,
          blockWrite: 4000,
          pids: 5,
        },
      },
      error: null,
    });
  });

  it("loads and shows overview, processes, networks and environment tabs", async () => {
    vi.mocked(dockerService.containerDetails).mockResolvedValue(detail);
    render(<DockerContainerDetailDialog distro="Ubuntu" container={container} onClose={vi.fn()} />);

    await waitFor(() => expect(dockerService.containerDetails).toHaveBeenCalledWith("Ubuntu", "c1"));
    expect(await screen.findByText(/Container details/)).toBeInTheDocument();
    expect(screen.getByTestId("container-detail-tab-overview")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText("nginx -g 'daemon off;'")).toBeInTheDocument();
    expect(screen.getByText("site_data")).toBeInTheDocument();
    expect(screen.getByText("1.5%")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("container-detail-tab-processes"));
    expect(screen.getByText("nginx -g daemon off;")).toBeInTheDocument();
    expect(screen.getByText("root")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("container-detail-tab-networks"));
    expect(screen.getByText("frontend")).toBeInTheDocument();
    expect(screen.getByText("172.18.0.2")).toBeInTheDocument();
    expect(screen.getByText("web, site-web-1")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("container-detail-tab-environment"));
    expect(screen.getByText("PATH")).toBeInTheDocument();
    expect(screen.getByText("/usr/local/bin:/usr/bin")).toBeInTheDocument();
  });

  it("shows the failure when inspect cannot be read", async () => {
    vi.mocked(dockerService.containerDetails).mockRejectedValue({
      kind: "commandFailed",
      message: "inspect failed",
    });
    render(<DockerContainerDetailDialog distro="Ubuntu" container={container} onClose={vi.fn()} />);
    expect(await screen.findByText("inspect failed")).toBeInTheDocument();
  });
});
