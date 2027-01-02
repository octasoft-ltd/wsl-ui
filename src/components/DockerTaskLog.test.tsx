import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  DockerTaskLog,
  DockerTaskLogView,
  cancelDockerTask,
  closeDockerTask,
  startDockerTask,
  type DockerTaskOutcome,
  type DockerTaskState,
} from "./DockerTaskLog";
import type { TaskEvent } from "../types/docker";
import { dockerService } from "../services/dockerService";

vi.mock("../services/dockerService", () => ({
  dockerService: { stopTask: vi.fn(async () => undefined) },
  normalizeDockerError: (error: unknown) => ({
    kind: "commandFailed",
    message: error instanceof Error ? error.message : String(error),
  }),
}));

function task(overrides: Partial<DockerTaskState> = {}): DockerTaskState {
  return {
    title: "Create container",
    distro: "Ubuntu",
    command: "docker run --rm nginx:1.27",
    lines: ["layer 1: pulled"],
    running: true,
    error: null,
    done: false,
    cancelled: false,
    session: 1,
    ...overrides,
  };
}

describe("DockerTaskLogView", () => {
  it("shows the exact command line and output while a task is running", () => {
    render(<DockerTaskLogView task={task()} onCancel={vi.fn()} onClose={vi.fn()} />);

    expect(screen.getByTestId("docker-task-command")).toHaveTextContent(
      "$ docker run --rm nginx:1.27",
    );
    expect(screen.getByTestId("docker-task-output")).toHaveTextContent("layer 1: pulled");
    expect(screen.getByTestId("docker-task-cancel")).toBeEnabled();
  });

  it("lets the user interrupt a running task", () => {
    const onCancel = vi.fn();
    render(<DockerTaskLogView task={task()} onCancel={onCancel} onClose={vi.fn()} />);

    fireEvent.click(screen.getByTestId("docker-task-cancel"));

    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it("shows the interruption instead of an error", () => {
    render(
      <DockerTaskLogView
        task={task({ running: false, cancelled: true })}
        onCancel={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    expect(screen.getByTestId("docker-task-cancelled")).toBeInTheDocument();
    expect(screen.queryByTestId("docker-task-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("docker-task-close")).toBeEnabled();
  });
});

describe("DockerTask controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(dockerService.stopTask).mockClear();
  });

  afterEach(() => {
    closeDockerTask();
    vi.useRealTimers();
  });

  it("batches streamed lines, then resolves done with a refreshed command", async () => {
    render(<DockerTaskLog />);
    let emit: ((event: TaskEvent) => void) | undefined;
    let settled: Promise<DockerTaskOutcome> | undefined;
    act(() => {
      settled = startDockerTask({
        title: "Create container",
        distro: "Ubuntu",
        run: async (_session, onEvent) => {
          emit = onEvent;
        },
      });
    });

    act(() => {
      emit!({ type: "command", data: "docker run --rm nginx:1.27" });
      emit!({ type: "line", data: "Pulling from library/nginx" });
      emit!({ type: "line", data: "Digest: sha256:abc" });
    });
    // Lines are only published by the 80 ms flush.
    expect(screen.getByTestId("docker-task-output")).not.toHaveTextContent(
      "Pulling from library/nginx",
    );

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByTestId("docker-task-output")).toHaveTextContent(
      "Pulling from library/nginx",
    );
    expect(screen.getByTestId("docker-task-output")).toHaveTextContent("Digest: sha256:abc");

    act(() => {
      emit!({ type: "done" });
    });
    await expect(settled).resolves.toBe("done");

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(screen.getByTestId("docker-task-done")).toBeInTheDocument();
    expect(screen.queryByTestId("docker-task-cancel")).not.toBeInTheDocument();

    act(() => closeDockerTask());
    expect(screen.queryByTestId("docker-task-done")).not.toBeInTheDocument();
  });

  it("stops the backend task on cancel and ignores late events", async () => {
    render(<DockerTaskLog />);
    let emit: ((event: TaskEvent) => void) | undefined;
    let release!: () => void;
    let settled: Promise<DockerTaskOutcome> | undefined;
    act(() => {
      settled = startDockerTask({
        title: "Compose · blog",
        distro: "Ubuntu",
        run: async (_session, onEvent) => {
          emit = onEvent;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        },
      });
    });

    act(() => {
      emit!({ type: "line", data: "Pulling web" });
      vi.advanceTimersByTime(100);
    });
    await act(async () => {
      await cancelDockerTask();
    });

    await expect(settled).resolves.toBe("cancelled");
    expect(dockerService.stopTask).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("docker-task-cancelled")).toBeInTheDocument();

    // The killed process may still report a non-zero exit through the channel.
    act(() => {
      emit!({ type: "error", data: { kind: "commandFailed", message: "killed" } });
      emit!({ type: "done" });
    });
    expect(screen.queryByTestId("docker-task-error")).not.toBeInTheDocument();
    expect(screen.getByTestId("docker-task-cancelled")).toBeInTheDocument();
    release();
  });
});
