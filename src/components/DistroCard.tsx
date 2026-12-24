import { useState, memo, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { Distribution } from "../types/distribution";
import { formatBytes, INSTALL_SOURCE_COLORS } from "../types/distribution";
import { useDistroStore } from "../store/distroStore";
import { useResourceStore } from "../store/resourceStore";
import { useNotificationStore } from "../store/notificationStore";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { ConfirmDialog } from "./ConfirmDialog";
import { DistroInfoDialog } from "./DistroInfoDialog";
import { NoRdpDetectedDialog } from "./NoRdpDetectedDialog";
import { QuickActionsMenu } from "./QuickActionsMenu";
import { Button, IconButton } from "./ui/Button";
import { PlayIcon, StopIcon, TrashIcon, SourceIcon, TerminalWindowIcon, MonitorIcon, ContainerIcon } from "./icons";

/** Orders Docker-button clicks across cards: only the newest one may open a window. */
let latestDockerOpenRequest = 0;

interface DistroCardProps {
  distro: Distribution;
  index?: number;
}

function DistroCardComponent({ distro, index = 0 }: DistroCardProps) {
  const { t } = useTranslation("dashboard");
  const { t: tDocker } = useTranslation("docker");
  const addNotification = useNotificationStore((s) => s.addNotification);
  const { startDistro, stopDistro, deleteDistro, openTerminal, openRemoteDesktop, actionInProgress, compactingDistro } = useDistroStore();
  const { getDistroResources } = useResourceStore();
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  const [showInfoDialog, setShowInfoDialog] = useState(false);
  const [showNoRdpDialog, setShowNoRdpDialog] = useState(false);
  const [dockerChecking, setDockerChecking] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    // StrictMode runs setup -> cleanup -> setup; restore the flag on setup.
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isRunning = distro.state === "Running";
  const isCompacting = compactingDistro === distro.name;
  const isDisabled = !!actionInProgress || isCompacting;

  // Get resource stats for this distro (only available when running)
  const resources = isRunning ? getDistroResources(distro.name) : undefined;

  const handleToggle = () => {
    if (isRunning) {
      stopDistro(distro.name);
    } else {
      startDistro(distro.name, distro.id);
    }
  };

  const handleDelete = () => {
    setShowDeleteConfirm(true);
  };

  const handleOpenRemoteDesktop = async () => {
    const result = await openRemoteDesktop(distro.name, distro.id);
    if (!result.success && result.type === "none") {
      // Show the "no RDP detected" dialog
      setShowNoRdpDialog(true);
    }
  };

  const handleOpenDocker = async () => {
    if (dockerChecking) return;
    if (!isRunning) {
      addNotification({
        type: "warning",
        title: tDocker("card.unavailableTitle", { distro: distro.name }),
        message: tDocker("card.notRunning", { distro: distro.name }),
      });
      return;
    }

    const requestId = ++latestDockerOpenRequest;
    setDockerChecking(true);
    try {
      // Open the window straight away instead of probing first: the Docker page
      // reads the engine once for everything (status and lists), so a separate
      // probe here would double the work. When the engine is unreachable the
      // page says why — not installed, daemon down, or socket denied — and hands
      // over the commands, a terminal in that distro and the Docker docs.
      await dockerService.openWindow(distro.name);
    } catch (raw) {
      if (requestId !== latestDockerOpenRequest || !mountedRef.current) return;
      const error = normalizeDockerError(raw);
      addNotification({
        type: "error",
        title: tDocker("card.unavailableTitle", { distro: distro.name }),
        message: [tDocker(`errorKind.${error.kind}`), tDocker(`hint.${error.kind}`), error.message]
          .filter(Boolean)
          .join(" · "),
      });
    } finally {
      if (mountedRef.current) setDockerChecking(false);
    }
  };

  const confirmDelete = () => {
    deleteDistro(distro.name);
    setShowDeleteConfirm(false);
  };

  // Stagger class based on index
  const staggerClass = `stagger-${Math.min(index + 1, 6)}`;

  // Get install source color for accent line
  const installSource = distro.metadata?.installSource || "unknown";
  const accentColor = INSTALL_SOURCE_COLORS[installSource];

  return (
    <>
      <div
        data-testid={`distro-card-${distro.name}`}
        className={`module-card p-4 animate-fade-slide-in ${staggerClass} ${isCompacting ? 'opacity-75' : ''}`}
      >
        {/* Badges row: WSL (left) + Primary + State (right) */}
        <div className="flex items-center justify-between mb-3">
          {/* WSL Version badge (color-coded by install source) - clickable to show info */}
          <button
            data-testid="wsl-version-badge"
            onClick={() => setShowInfoDialog(true)}
            className="btn-cyber text-[10px] font-mono font-semibold px-2 py-1 rounded uppercase tracking-wider flex items-center gap-1.5 leading-none cursor-pointer transition-all hover:shadow-lg"
            style={{
              backgroundColor: `${accentColor}20`,
              color: accentColor,
              borderWidth: '1px',
              borderColor: `${accentColor}50`,
              // @ts-expect-error CSS custom property for hover shadow
              '--tw-shadow-color': `${accentColor}30`,
            }}
            title="Click to view distribution info"
          >
            v{distro.version}
            <SourceIcon source={installSource} className="!w-3.5 !h-3.5" />
          </button>

          {/* Primary + State badges */}
          <div className="flex items-center gap-2">
            {distro.isDefault && (
              <span
                className="text-[10px] px-2 py-1 bg-[rgba(var(--accent-primary-rgb),0.1)] text-theme-accent-primary rounded border border-[rgba(var(--accent-primary-rgb),0.3)] font-mono font-semibold uppercase tracking-wider"
                data-testid="primary-badge"
              >
                {t('common:status.primary')}
              </span>
            )}
            {isCompacting ? (
              <span
                data-testid="compacting-badge"
                className="text-[10px] font-mono font-semibold px-3 py-1 rounded uppercase tracking-wider bg-[rgba(var(--accent-primary-rgb),0.15)] text-theme-accent-primary border border-[rgba(var(--accent-primary-rgb),0.4)] flex items-center gap-1.5"
              >
                <svg className="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                </svg>
                {t('common:status.compacting')}
              </span>
            ) : (
              <span
                data-testid="state-badge"
                className={`text-[10px] font-mono font-semibold px-3 py-1 rounded uppercase tracking-wider ${
                  isRunning
                    ? "bg-[rgba(var(--status-running-rgb),0.1)] text-theme-status-running border border-[rgba(var(--status-running-rgb),0.3)]"
                    : "bg-theme-bg-tertiary text-theme-text-muted border border-theme-border-secondary"
                }`}
              >
                {isRunning ? t('common:status.online') : t('common:status.offline')}
              </span>
            )}
          </div>
        </div>

        {/* Distro name and info */}
        <div className="flex items-center gap-3 mb-4">
          {/* Status indicator with pulsing ring */}
          <div className={`status-indicator ${isRunning ? 'running' : ''}`}>
            <div
              className={`w-3 h-3 rounded-full transition-all ${
                isRunning
                  ? "bg-theme-status-running shadow-lg shadow-[rgba(var(--status-running-rgb),0.5)]"
                  : "bg-theme-status-stopped"
              }`}
            />
          </div>
          <div className="min-w-0 flex-1">
            <h3 className="font-semibold text-theme-text-primary text-lg break-words">
              {distro.name}
            </h3>
            <p className="text-xs font-mono text-theme-text-muted mt-0.5">
              {distro.osInfo ? (
                <span className="text-theme-text-secondary">{distro.osInfo}</span>
              ) : (
                <span>WSL {distro.version}</span>
              )}
            </p>
          </div>
        </div>

        {/* Telemetry section */}
        <div className="grid grid-cols-3 gap-4 mb-4 p-2.5 bg-theme-bg-primary/50 rounded-lg border border-theme-border-primary">
          {/* Disk */}
          <div className="text-center">
            <span className="data-label block mb-1">{t('common:label.disk')}</span>
            <span className="data-value text-sm text-theme-text-secondary">
              {distro.diskSize && distro.diskSize > 0 ? formatBytes(distro.diskSize) : '—'}
            </span>
          </div>

          {/* Memory */}
          <div className="text-center border-x border-theme-border-primary">
            <span className="data-label block mb-1">{t('common:label.memory')}</span>
            <span data-testid="memory-usage" className="data-value text-sm text-theme-accent-primary">
              {resources ? formatBytes(resources.memoryUsedBytes) : '—'}
            </span>
          </div>

          {/* CPU */}
          <div className="text-center">
            <span className="data-label block mb-1">{t('common:label.cpu')}</span>
            <span data-testid="cpu-usage" className="data-value text-sm text-theme-status-warning">
              {resources?.cpuPercent != null ? `${resources.cpuPercent.toFixed(1)}%` : '—'}
            </span>
          </div>
        </div>

        {/* Lifecycle row: start/stop + quick actions + delete */}
        <div className="flex items-center gap-2">
          <button
            onClick={handleToggle}
            disabled={isDisabled}
            data-testid={isRunning ? "stop-button" : "start-button"}
            className={`btn-cyber flex-1 px-4 py-2.5 text-sm font-semibold rounded-lg transition-all disabled:opacity-50 disabled:cursor-not-allowed ${
              isRunning
                ? "bg-[rgba(var(--status-warning-rgb),0.1)] text-theme-status-warning border border-[rgba(var(--status-warning-rgb),0.3)] hover:bg-[rgba(var(--status-warning-rgb),0.2)] hover:shadow-lg hover:shadow-[rgba(var(--status-warning-rgb),0.1)]"
                : "bg-[rgba(var(--status-running-rgb),0.1)] text-theme-status-running border border-[rgba(var(--status-running-rgb),0.3)] hover:bg-[rgba(var(--status-running-rgb),0.2)] hover:shadow-lg hover:shadow-[rgba(var(--status-running-rgb),0.1)]"
            }`}
          >
            {isRunning ? (
              <span className="flex items-center justify-center gap-2">
                <StopIcon size="sm" />
                {t('card.suspend')}
              </span>
            ) : (
              <span className="flex items-center justify-center gap-2">
                <PlayIcon size="sm" />
                {t('card.launch')}
              </span>
            )}
          </button>

          <QuickActionsMenu distro={distro} disabled={isDisabled} />

          <IconButton
            icon={<TrashIcon size="sm" />}
            label={t('card.deleteDistro')}
            variant="danger"
            className="btn-cyber"
            onClick={handleDelete}
            disabled={isDisabled}
            data-testid="delete-button"
          />
        </div>

        {/* Shortcuts row: terminal, remote desktop and Docker containers */}
        <div className="mt-2 flex items-stretch gap-2">
          <Button
            variant="secondary"
            size="sm"
            className="btn-cyber flex-1 min-w-0 justify-center"
            icon={<TerminalWindowIcon size="sm" className="text-amber-500" />}
            onClick={() => openTerminal(distro.name, distro.id)}
            disabled={isDisabled}
            data-testid="terminal-button"
            title={t('card.openTerminal')}
          >
            <span className="truncate">{t('card.terminalShort')}</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            className="btn-cyber flex-1 min-w-0 justify-center"
            icon={<MonitorIcon size="sm" className="text-blue-500" />}
            onClick={handleOpenRemoteDesktop}
            disabled={isDisabled}
            data-testid="rdp-button"
            title={t('card.openRdp')}
          >
            <span className="truncate">{t('card.rdpShort')}</span>
          </Button>

          <Button
            variant="secondary"
            size="sm"
            className="btn-cyber flex-1 min-w-0 justify-center"
            icon={<ContainerIcon size="sm" className="text-theme-accent-primary" />}
            onClick={handleOpenDocker}
            disabled={isDisabled}
            loading={dockerChecking}
            data-testid={`docker-button-${distro.name}`}
            title={tDocker('card.button')}
          >
            <span className="truncate">{tDocker('card.button')}</span>
          </Button>
        </div>

      </div>

      <ConfirmDialog
        isOpen={showDeleteConfirm}
        title={t('deleteDialog.title')}
        message={
          distro.isDefault
            ? t('deleteDialog.messageDefault', { name: distro.name })
            : t('deleteDialog.message', { name: distro.name })
        }
        confirmLabel={t('deleteDialog.confirm')}
        onConfirm={confirmDelete}
        onCancel={() => setShowDeleteConfirm(false)}
        danger
      />

      <DistroInfoDialog
        isOpen={showInfoDialog}
        distro={distro}
        onClose={() => setShowInfoDialog(false)}
      />

      <NoRdpDetectedDialog
        isOpen={showNoRdpDialog}
        onClose={() => setShowNoRdpDialog(false)}
      />
    </>
  );
}

// Wrap with React.memo for performance optimization
// This prevents unnecessary re-renders when the distro prop hasn't changed
export const DistroCard = memo(DistroCardComponent);
DistroCard.displayName = 'DistroCard';
