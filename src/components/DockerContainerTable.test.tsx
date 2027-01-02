import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { DockerContainer } from "../types/docker";
import { useDockerStatsStore } from "../store/dockerStatsStore";
import { DockerContainerTable } from "./DockerContainerTable";

function container(name: string, overrides: Partial<DockerContainer> = {}): DockerContainer {
  return {
    id: `id-${name}`,
    name,
    image: `${name}:latest`,
    state: "running",
    running: true,
    health: "healthy",
    composeProject: "site",
    composeService: name,
    ports: [{ containerPort: "80/tcp", hostIp: "127.0.0.1", hostPort: "8080" }],
    ...overrides,
  };
}

function renderTable(overrides: Partial<Parameters<typeof DockerContainerTable>[0]> = {}) {
  const props: Parameters<typeof DockerContainerTable>[0] = {
    containers: [container("web"), container("db", { composeProject: null })],
    selectedIds: new Set<string>(),
    onToggleSelect: vi.fn(),
    onToggleAll: vi.fn(),
    sort: { key: "name", direction: "asc" },
    onSort: vi.fn(),
    groupByCompose: false,
    busy: false,
    onDetails: vi.fn(),
    onAction: vi.fn(),
    onLogs: vi.fn(),
    onConsole: vi.fn(),
    onUpdate: vi.fn(),
    onRename: vi.fn(),
    ...overrides,
  };
  render(<DockerContainerTable {...props} />);
  return props;
}

describe("DockerContainerTable", () => {
  beforeEach(() => {
    useDockerStatsStore.setState({
      samples: {
        "id-web": {
          id: "id-web",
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

  it("shows resource columns, sorts, selects and opens details", () => {
    const props = renderTable();
    const row = screen.getByTestId("container-row-web");
    expect(within(row).getByText("1.5%")).toBeInTheDocument();
    expect(within(row).getByText("↓ 1000 B ↑ 2.0 KB")).toBeInTheDocument();
    expect(within(row).getByText("R 2.9 KB W 3.9 KB")).toBeInTheDocument();
    expect(within(row).getByText("5")).toBeInTheDocument();

    fireEvent.click(within(row).getByTestId("container-select-web"));
    expect(props.onToggleSelect).toHaveBeenCalledWith("id-web");
    fireEvent.click(within(row).getByTestId("container-details-web"));
    expect(props.onDetails).toHaveBeenCalledWith(props.containers[0]);

    fireEvent.click(screen.getByRole("button", { name: "CPU" }));
    expect(props.onSort).toHaveBeenCalledWith("cpu");
  });

  it("groups by Compose and exposes pause on a running row", () => {
    const props = renderTable({ groupByCompose: true });
    expect(screen.getByText("site")).toBeInTheDocument();
    expect(screen.getByText("Ungrouped")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("container-row-pause-web"));
    expect(props.onAction).toHaveBeenCalledWith(props.containers[0], "pause");
  });
});
