import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { DockerContainer, DockerContainerDetail, DockerError } from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { useDockerStatsStore } from "../store/dockerStatsStore";
import { Button, IconButton } from "./ui/Button";
import { LoadingSpinner } from "./ui/States";
import { Modal } from "./ui/Modal";
import { CloseIcon, InfoIcon } from "./icons";

type DetailTab = "overview" | "processes" | "networks" | "environment";
const TABS: DetailTab[] = ["overview", "processes", "networks", "environment"];

function formatSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}

function formatDate(value: string | null | undefined): string {
  if (!value || value.startsWith("0001-")) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function healthLabel(t: (key: string) => string, health: string | null): string | null {
  if (!health || health === "none") return null;
  const key = `health.${health}`;
  const translated = t(key);
  return translated === key ? health : translated;
}

function stateLabel(t: (key: string) => string, state: string): string {
  const key = `state.${state}`;
  const translated = t(key);
  return translated === key ? state : translated;
}

function InfoField({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="min-w-0 rounded-md border border-theme-border-primary bg-theme-bg-secondary/40 px-3 py-2">
      <p className="text-[10px] font-mono uppercase tracking-wider text-theme-text-muted">{label}</p>
      <p className={`mt-1 break-words text-xs text-theme-text-secondary ${mono ? "font-mono" : ""}`}>
        {value || "—"}
      </p>
    </div>
  );
}

function ContainerUsageSummary({ container }: { container: DockerContainer }) {
  const { t } = useTranslation("docker");
  const stats = useDockerStatsStore((state) => {
    if (Object.prototype.hasOwnProperty.call(state.samples, container.id)) {
      return state.samples[container.id];
    }
    if (container.name && Object.prototype.hasOwnProperty.call(state.samples, container.name)) {
      return state.samples[container.name];
    }
    return undefined;
  });
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
      <InfoField label={t("containerDetails.fields.cpu")} value={stats ? `${stats.cpuPercent.toFixed(1)}%` : "—"} mono />
      <InfoField
        label={t("containerDetails.fields.memory")}
        value={stats ? `${formatSize(stats.memoryUsed)} / ${formatSize(stats.memoryLimit)}` : "—"}
        mono
      />
      <InfoField
        label={t("containerDetails.fields.networkIo")}
        value={stats ? `${formatSize(stats.networkRx)} / ${formatSize(stats.networkTx)}` : "—"}
        mono
      />
      <InfoField
        label={t("containerDetails.fields.blockIo")}
        value={stats ? `${formatSize(stats.blockRead)} / ${formatSize(stats.blockWrite)}` : "—"}
        mono
      />
      <InfoField label={t("containerDetails.fields.pids")} value={stats ? String(stats.pids ?? 0) : "—"} mono />
    </div>
  );
}

export function DockerContainerDetailDialog({
  distro,
  container,
  onClose,
}: {
  distro: string;
  container: DockerContainer;
  onClose: () => void;
}) {
  const { t } = useTranslation("docker");
  const [detail, setDetail] = useState<DockerContainerDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<DockerError | null>(null);
  const [tab, setTab] = useState<DetailTab>("overview");

  useEffect(() => {
    let disposed = false;
    setDetail(null);
    setError(null);
    setLoading(true);
    setTab("overview");
    void dockerService
      .containerDetails(distro, container.id)
      .then((value) => {
        if (!disposed) setDetail(value);
      })
      .catch((raw) => {
        if (!disposed) setError(normalizeDockerError(raw));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [distro, container.id]);

  const health = detail?.health ? healthLabel((key) => t(key), detail.health) : null;

  return (
    <Modal isOpen onClose={onClose} size="xl" labelledBy="docker-container-details-title">
      <div className="flex max-h-[82vh] flex-col gap-3 overflow-hidden p-5" data-testid="docker-container-details">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 id="docker-container-details-title" className="flex items-center gap-2 text-sm font-semibold text-theme-text-primary">
              <InfoIcon size="sm" className="text-theme-accent-primary" />
              <span className="truncate">{t("containerDetails.title", { name: container.name || container.id.slice(0, 12) })}</span>
            </h2>
            <p className="mt-1 truncate font-mono text-[11px] text-theme-text-muted" title={container.image}>
              {container.image}
            </p>
          </div>
          <IconButton
            icon={<CloseIcon size="sm" />}
            label={t("close")}
            variant="ghost"
            size="sm"
            onClick={onClose}
          />
        </div>

        {loading ? (
          <div className="flex items-center justify-center py-14">
            <LoadingSpinner size="md" label={t("containerDetails.loading")} />
          </div>
        ) : error ? (
          <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
            <span className="mr-2 font-mono uppercase text-theme-status-error">{t(`errorKind.${error.kind}`)}</span>
            <span className="break-words text-theme-text-secondary">{error.message}</span>
          </div>
        ) : detail ? (
          <>
            <div className="flex flex-wrap items-center gap-1 border-b border-theme-border-primary pb-2" role="tablist">
              {TABS.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  aria-selected={tab === item}
                  onClick={() => setTab(item)}
                  className={`rounded-md px-3 py-1.5 text-xs transition-colors ${
                    tab === item
                      ? "bg-theme-bg-tertiary text-theme-text-primary"
                      : "text-theme-text-muted hover:text-theme-text-primary"
                  }`}
                  data-testid={`container-detail-tab-${item}`}
                >
                  {t(`containerDetails.tabs.${item}`)}
                </button>
              ))}
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto pr-1">
              {tab === "overview" && (
                <div className="space-y-4">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <InfoField label={t("containerDetails.fields.created")} value={formatDate(detail.created)} />
                    <InfoField label={t("containerDetails.fields.imageId")} value={detail.imageId} mono />
                    <InfoField label={t("containerDetails.fields.command")} value={detail.command} mono />
                    <InfoField label={t("containerDetails.fields.restartPolicy")} value={detail.restartPolicy} mono />
                    <InfoField
                      label={t("containerDetails.fields.state")}
                      value={[stateLabel((key) => t(key), detail.state), health].filter(Boolean).join(" · ")}
                    />
                    <InfoField label={t("containerDetails.fields.health")} value={health ?? "—"} />
                  </div>

                  <section>
                    <h3 className="mb-2 text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
                      {t("containerDetails.fields.usage")}
                    </h3>
                    <ContainerUsageSummary container={container} />
                  </section>

                  <section>
                    <h3 className="mb-2 text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
                      {t("containerDetails.fields.ports")}
                    </h3>
                    {detail.ports.length === 0 ? (
                      <p className="text-xs text-theme-text-muted">{t("containers.noPorts")}</p>
                    ) : (
                      <div className="flex flex-wrap gap-1.5">
                        {detail.ports.map((port, index) => (
                          <span
                            key={`${port.containerPort}-${port.hostIp ?? ""}-${port.hostPort ?? ""}-${index}`}
                            className="rounded border border-theme-border-secondary bg-theme-bg-tertiary px-1.5 py-0.5 font-mono text-[10px] text-theme-text-secondary"
                          >
                            {port.hostPort ? `${port.hostIp || "0.0.0.0"}:${port.hostPort} → ` : ""}
                            {port.containerPort}
                          </span>
                        ))}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
                      {t("containerDetails.fields.mounts")}
                    </h3>
                    {detail.mounts.length === 0 ? (
                      <p className="text-xs text-theme-text-muted">{t("containerDetails.fields.noMounts")}</p>
                    ) : (
                      <div className="space-y-1.5">
                        {detail.mounts.map((mount, index) => (
                          <div
                            key={`${mount.destination}-${mount.source}-${index}`}
                            className="flex flex-wrap items-center gap-2 rounded-md border border-theme-border-primary bg-theme-bg-secondary/40 px-2.5 py-1.5 text-[11px]"
                          >
                            <span className="badge-accent">{mount.kind}</span>
                            {mount.name && <span className="font-mono text-theme-text-primary">{mount.name}</span>}
                            <span className="font-mono text-theme-text-secondary">{mount.destination}</span>
                            {mount.source && (
                              <span className="min-w-0 break-all font-mono text-theme-text-muted">{mount.source}</span>
                            )}
                            {mount.readOnly && <span className="badge-offline">{t("containerDetails.fields.readOnly")}</span>}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              )}

              {tab === "processes" && (
                <div>
                  {!detail.running ? (
                    <p className="py-8 text-center text-xs text-theme-text-muted">{t("containerDetails.processes.notRunning")}</p>
                  ) : detail.processes.length === 0 ? (
                    <p className="py-8 text-center text-xs text-theme-text-muted">{t("containerDetails.processes.empty")}</p>
                  ) : (
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-theme-border-primary text-[10px] font-mono uppercase tracking-wider text-theme-text-muted">
                          <th className="px-2 py-2 font-normal">{t("containerDetails.processes.pid")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.processes.user")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.processes.cpu")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.processes.memory")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.processes.elapsed")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.processes.command")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.processes.map((process) => (
                          <tr key={process.pid} className="border-b border-theme-border-primary/60 last:border-b-0">
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{process.pid}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{process.user}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{process.cpu}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{process.memory}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-muted">{process.elapsed}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-primary">{process.command}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {tab === "networks" && (
                <div>
                  {detail.networks.length === 0 ? (
                    <p className="py-8 text-center text-xs text-theme-text-muted">{t("containerDetails.networks.empty")}</p>
                  ) : (
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-theme-border-primary text-[10px] font-mono uppercase tracking-wider text-theme-text-muted">
                          <th className="px-2 py-2 font-normal">{t("containerDetails.networks.name")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.networks.ipv4")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.networks.ipv6")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.networks.gateway")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.networks.mac")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.networks.aliases")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.networks.map((network) => (
                          <tr key={network.name} className="border-b border-theme-border-primary/60 last:border-b-0">
                            <td className="px-2 py-2 font-mono text-theme-text-primary">{network.name}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{network.ipv4Address || "—"}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{network.ipv6Address || "—"}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-secondary">{network.gateway || "—"}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-muted">{network.macAddress || "—"}</td>
                            <td className="px-2 py-2 font-mono text-theme-text-muted">
                              {network.aliases.length > 0 ? network.aliases.join(", ") : "—"}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}

              {tab === "environment" && (
                <div>
                  {detail.environment.length === 0 ? (
                    <p className="py-8 text-center text-xs text-theme-text-muted">{t("containerDetails.environment.empty")}</p>
                  ) : (
                    <table className="w-full table-fixed text-left text-xs">
                      <thead>
                        <tr className="border-b border-theme-border-primary text-[10px] font-mono uppercase tracking-wider text-theme-text-muted">
                          <th className="w-1/3 px-2 py-2 font-normal">{t("containerDetails.environment.key")}</th>
                          <th className="px-2 py-2 font-normal">{t("containerDetails.environment.value")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {detail.environment.map((entry, index) => (
                          <tr key={`${entry.key}-${index}`} className="border-b border-theme-border-primary/60 last:border-b-0">
                            <td className="break-all px-2 py-2 font-mono text-theme-text-secondary">{entry.key}</td>
                            <td className="break-all whitespace-pre-wrap px-2 py-2 font-mono text-theme-text-primary">
                              {entry.value}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              )}
            </div>
          </>
        ) : null}

        <div className="flex justify-end border-t border-theme-border-primary pt-3">
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t("close")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
