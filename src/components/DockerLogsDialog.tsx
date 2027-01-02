/**
 * Container log follow dialog. It owns its stream and line buffer, so a chatty
 * container never re-renders the rest of the Docker page; lines are flushed in
 * 80 ms batches instead of one React update per line.
 */

import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DockerContainer, DockerError, LogsEvent } from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { useBatchedLines } from "../hooks/useBatchedLines";
import { Modal } from "./ui/Modal";
import { IconButton } from "./ui/Button";
import { LoadingSpinner } from "./ui/States";
import { CloseIcon, LogsIcon } from "./icons";

let lastLogsSession = 0;
function nextLogsSession(): number {
  lastLogsSession = Math.max(Date.now(), lastLogsSession + 1);
  return lastLogsSession;
}

export function DockerLogsDialog({
  distro,
  container,
  tail,
  onTailChange,
  windowVisible,
  onClose,
}: {
  distro: string;
  container: DockerContainer;
  tail: number;
  onTailChange: (tail: number) => void;
  windowVisible: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation("docker");
  const [error, setError] = useState<DockerError | null>(null);
  const [loading, setLoading] = useState(true);
  const { lines, push, flush, clear } = useBatchedLines(2000, 80);

  useEffect(() => {
    if (!windowVisible) {
      setLoading(false);
      return;
    }
    let disposed = false;
    let sawLine = false;
    const session = nextLogsSession();
    clear();
    setError(null);
    setLoading(true);
    dockerService
      .startLogs(distro, container.id, tail, session, (event: LogsEvent) => {
        if (disposed) return;
        if (event.type === "line") {
          push(event.data);
          // Show the first line immediately, then batch the rest; releasing
          // the spinner before the buffer flushes would flash "no output".
          if (!sawLine) {
            sawLine = true;
            flush();
            setLoading(false);
          }
        } else if (event.type === "error") {
          flush();
          setError(event.data);
          setLoading(false);
        } else {
          flush();
          setLoading(false);
        }
      })
      .then(() => {
        // A container with no log output yet sends nothing further; release the
        // spinner once the follow stream is confirmed running.
        if (!disposed) setLoading(false);
      })
      .catch((raw) => {
        if (disposed) return;
        setError(normalizeDockerError(raw));
        setLoading(false);
      });
    return () => {
      disposed = true;
      void dockerService.stopLogs(distro, session).catch(() => undefined);
    };
  }, [distro, container.id, tail, windowVisible, clear, push, flush]);

  const text = lines.join("\n");

  return (
    <Modal isOpen onClose={onClose} size="lg" labelledBy="docker-logs-title">
      <div className="p-5 space-y-3">
        <div className="flex items-center justify-between">
          <h2
            id="docker-logs-title"
            className="flex items-center gap-2 text-sm font-semibold text-theme-text-primary"
          >
            <LogsIcon size="sm" />
            {t("logs.title", { name: container.name })}
          </h2>
          <IconButton
            icon={<CloseIcon size="sm" />}
            label={t("close")}
            variant="ghost"
            size="sm"
            onClick={onClose}
          />
        </div>

        <div className="flex items-center gap-3">
          <label htmlFor="docker-log-tail" className="data-label">
            {t("logs.tail")}
          </label>
          <select
            id="docker-log-tail"
            value={tail}
            onChange={(event) => onTailChange(Number(event.target.value))}
            className="bg-theme-bg-tertiary border border-theme-border-secondary rounded-md px-2 py-1 text-xs text-theme-text-primary focus:outline-none focus:border-theme-border-accent"
          >
            {[100, 200, 500, 1000, 2000].map((n) => (
              <option key={n} value={n}>
                {n}
              </option>
            ))}
          </select>
        </div>

        {error ? (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs text-theme-text-secondary">
            <span className="font-mono uppercase text-theme-status-error mr-2">
              {t(`errorKind.${error.kind}`)}
            </span>
            {error.message}
          </div>
        ) : loading ? (
          <div className="flex items-center justify-center py-12">
            <LoadingSpinner size="md" label={t("loading")} />
          </div>
        ) : text ? (
          <pre
            className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all bg-theme-bg-primary border border-theme-border-primary rounded-lg p-3 max-h-[55vh] overflow-auto text-theme-text-secondary"
            data-testid="docker-logs-output"
          >
            {text}
          </pre>
        ) : (
          <p className="py-10 text-center text-xs text-theme-text-muted">{t("logs.empty")}</p>
        )}
      </div>
    </Modal>
  );
}
