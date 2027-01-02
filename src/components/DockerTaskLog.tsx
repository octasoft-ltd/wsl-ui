/**
 * Long-running Docker tasks (container create, compose actions, prunes) show
 * the exact command, stream its output, and can be interrupted without closing
 * the form.
 *
 * State lives in a module store so streamed lines only re-render the task
 * dialog. The page subscribes to `running` alone (for its busy indicator);
 * lines are flushed in 80 ms batches.
 */

import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import type { DockerError, TaskEvent } from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { Modal } from "./ui/Modal";
import { Button, IconButton } from "./ui/Button";
import { CloseIcon, StopIcon, TerminalWindowIcon } from "./icons";

export interface DockerTaskStart {
  title: string;
  distro: string;
  command?: string;
  run: (session: number, onEvent: (event: TaskEvent) => void) => Promise<void>;
}

export interface DockerTaskState {
  title: string;
  distro: string;
  command: string;
  lines: string[];
  running: boolean;
  error: DockerError | null;
  done: boolean;
  cancelled: boolean;
  session: number;
}

export type DockerTaskOutcome = "done" | "cancelled" | "failed";

const MAX_TASK_LINES = 1000;
const FLUSH_MS = 80;
let lastTaskSession = 0;
let pendingLines: string[] = [];
let flushTimer: number | null = null;
let resolver: { session: number; resolve: (outcome: DockerTaskOutcome) => void } | null = null;

const useDockerTaskStore = create<{ task: DockerTaskState | null }>(() => ({ task: null }));

function currentTask(): DockerTaskState | null {
  return useDockerTaskStore.getState().task;
}

function setTask(task: DockerTaskState | null) {
  useDockerTaskStore.setState({ task });
}

function clearFlushTimer() {
  if (flushTimer !== null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
}

function flushTaskLines() {
  clearFlushTimer();
  if (pendingLines.length === 0) return;
  const active = currentTask();
  if (!active) {
    pendingLines = [];
    return;
  }
  const batch = pendingLines;
  pendingLines = [];
  const next = active.lines.concat(batch);
  setTask({
    ...active,
    lines: next.length > MAX_TASK_LINES ? next.slice(next.length - MAX_TASK_LINES) : next,
  });
}

function scheduleTaskFlush() {
  if (flushTimer !== null) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    flushTaskLines();
  }, FLUSH_MS);
}

/** Session ids must outrank earlier ones even after a webview reload. */
function nextTaskSession(): number {
  lastTaskSession = Math.max(Date.now(), lastTaskSession + 1);
  return lastTaskSession;
}

function settle(session: number, outcome: DockerTaskOutcome) {
  if (currentTask()?.session !== session) return;
  const pending = resolver;
  resolver = null;
  if (pending?.session === session) pending.resolve(outcome);
}

export function startDockerTask(request: DockerTaskStart): Promise<DockerTaskOutcome> {
  // One task dialog at a time; the page is busy while it runs.
  if (currentTask()?.running) return Promise.resolve("failed");
  const session = nextTaskSession();
  pendingLines = [];
  clearFlushTimer();
  setTask({
    title: request.title,
    distro: request.distro,
    command: request.command ?? "",
    lines: [],
    running: true,
    error: null,
    done: false,
    cancelled: false,
    session,
  });
  return new Promise<DockerTaskOutcome>((resolve) => {
    resolver = { session, resolve };
    const onEvent = (event: TaskEvent) => {
      const active = currentTask();
      if (!active || active.session !== session || !active.running) return;
      if (event.type === "command") {
        setTask({ ...active, command: event.data });
      } else if (event.type === "line") {
        pendingLines.push(event.data);
        scheduleTaskFlush();
      } else if (event.type === "done") {
        flushTaskLines();
        const latest = currentTask();
        if (!latest || latest.session !== session) return;
        setTask({ ...latest, running: false, done: true });
        settle(session, "done");
      } else {
        flushTaskLines();
        const latest = currentTask();
        if (!latest || latest.session !== session) return;
        setTask({ ...latest, running: false, error: event.data });
        settle(session, "failed");
      }
    };
    void request.run(session, onEvent).catch((raw) => {
      const active = currentTask();
      if (!active || active.session !== session || !active.running) return;
      flushTaskLines();
      const latest = currentTask();
      if (!latest || latest.session !== session) return;
      setTask({ ...latest, running: false, error: normalizeDockerError(raw) });
      settle(session, "failed");
    });
  });
}

export async function cancelDockerTask(): Promise<void> {
  const active = currentTask();
  if (!active || !active.running) return;
  flushTaskLines();
  const latest = currentTask();
  if (!latest || !latest.running) return;
  setTask({ ...latest, running: false, cancelled: true });
  // A killed process sends no Done/Error: this stop owns the outcome.
  void dockerService.stopTask(active.distro, active.session).catch(() => undefined);
  settle(active.session, "cancelled");
}

export function closeDockerTask(): void {
  const active = currentTask();
  if (!active || active.running) return;
  pendingLines = [];
  clearFlushTimer();
  setTask(null);
}

/** The page uses this for its busy state; it changes only at task start/end. */
export function useDockerTaskRunning(): boolean {
  return useDockerTaskStore((state) => Boolean(state.task?.running));
}

/** The dialog alone subscribes to the command and output lines. */
export function DockerTaskLog() {
  const task = useDockerTaskStore((state) => state.task);
  // Bind the exported handlers once for this component so the modal callbacks
  // stay stable across streamed line updates.
  const onCancel = useCallback(() => void cancelDockerTask(), []);
  const onClose = useCallback(() => closeDockerTask(), []);
  return <DockerTaskLogView task={task} onCancel={onCancel} onClose={onClose} />;
}

export function DockerTaskLogView({
  task,
  onCancel,
  onClose,
}: {
  task: DockerTaskState | null;
  onCancel: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("docker");
  if (!task) return null;
  const output = task.lines.join("\n");
  return (
    <Modal
      isOpen
      onClose={() => {
        if (!task.running) onClose();
      }}
      closeOnBackdrop={!task.running}
      size="lg"
      labelledBy="docker-task-title"
    >
      <div className="p-5 space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2
            id="docker-task-title"
            className="flex items-center gap-2 text-sm font-semibold text-theme-text-primary"
          >
            <TerminalWindowIcon size="sm" />
            {task.title}
          </h2>
          <IconButton
            icon={<CloseIcon size="sm" />}
            label={t("close")}
            variant="ghost"
            size="sm"
            disabled={task.running}
            onClick={onClose}
            data-testid="docker-task-close-icon"
          />
        </div>

        <div className="space-y-1">
          <p className="data-label">{t("task.command")}</p>
          <pre
            className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-primary"
            data-testid="docker-task-command"
          >
            {task.command ? `$ ${task.command}` : "…"}
          </pre>
        </div>

        {task.error && (
          <div
            className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs"
            role="alert"
            data-testid="docker-task-error"
          >
            <span className="font-mono uppercase text-theme-status-error mr-2">
              {t(`errorKind.${task.error.kind}`)}
            </span>
            <span className="text-theme-text-secondary break-words">{task.error.message}</span>
          </div>
        )}
        {task.cancelled && !task.error && (
          <p className="text-xs text-theme-status-warning" data-testid="docker-task-cancelled">
            {t("task.interrupted")}
          </p>
        )}
        {task.done && !task.error && (
          <p className="text-xs text-theme-status-success" data-testid="docker-task-done">
            {t("task.done")}
          </p>
        )}

        <div className="space-y-1">
          <p className="data-label">{t("task.output")}</p>
          <pre
            className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-secondary"
            data-testid="docker-task-output"
          >
            {output || (task.running ? t("pull.waiting") : t("task.noOutput"))}
          </pre>
        </div>

        <div className="flex justify-end gap-2">
          {task.running ? (
            <Button
              variant="secondary"
              size="sm"
              icon={<StopIcon size="sm" />}
              onClick={onCancel}
              data-testid="docker-task-cancel"
            >
              {t("task.interrupt")}
            </Button>
          ) : (
            <Button variant="primary" size="sm" onClick={onClose} data-testid="docker-task-close">
              {t("close")}
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
