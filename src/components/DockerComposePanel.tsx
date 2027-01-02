/**
 * Compose stacks tab: stacks are derived from the compose labels the snapshot
 * already carries (zero extra spawns). The file itself lives under
 * ~/.wsl-ui/compose/<project>/docker-compose.yaml inside the distribution;
 * validation is the engine's own `compose config` so there is no second YAML
 * parser in the app.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ComposeActionName, ComposeTool, DockerContainer, DockerError, LogsEvent } from "../types/docker";
import { dockerService, normalizeDockerError } from "../services/dockerService";
import { useDockerStore } from "../store/dockerStore";
import { Button, IconButton } from "./ui/Button";
import { Modal } from "./ui/Modal";
import { Input, Select } from "./ui/Input";
import { LoadingSpinner } from "./ui/States";
import { ConfirmDialog } from "./ConfirmDialog";
import { ComposeForm } from "./ComposeForm";
import { useWindowVisible } from "../hooks/useWindowVisible";
import { useBatchedLines } from "../hooks/useBatchedLines";
import { CloseIcon, DownloadIcon, LogsIcon, RefreshIcon, StopIcon, TrashIcon, WarningIcon } from "./icons";

export interface ComposeTemplate {
  id: string;
  yaml: string;
}

/** Offline only: no remote catalogue, no trust story to invent. */
export const COMPOSE_TEMPLATES: ComposeTemplate[] = [
  {
    id: "postgres",
    yaml: `services:
  postgres:
    image: postgres:16
    restart: unless-stopped
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: change-me
      POSTGRES_DB: app
    ports:
      - "127.0.0.1:5432:5432"
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app"]
      interval: 10s
      timeout: 5s
      retries: 5
volumes:
  postgres_data:
# source: https://hub.docker.com/_/postgres
`,
  },
  {
    id: "redis",
    yaml: `services:
  redis:
    image: redis:7
    restart: unless-stopped
    command: ["redis-server", "--appendonly", "yes"]
    ports:
      - "127.0.0.1:6379:6379"
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 10s
      timeout: 5s
      retries: 5
volumes:
  redis_data:
# source: https://hub.docker.com/_/redis
`,
  },
  {
    id: "mysql",
    yaml: `services:
  mysql:
    image: mysql:8.4
    restart: unless-stopped
    environment:
      MYSQL_ROOT_PASSWORD: change-me
      MYSQL_DATABASE: app
    ports:
      - "127.0.0.1:3306:3306"
    volumes:
      - mysql_data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "mysqladmin", "ping", "-h", "127.0.0.1", "-uroot", "-pchange-me"]
      interval: 10s
      timeout: 5s
      retries: 10
volumes:
  mysql_data:
# source: https://hub.docker.com/_/mysql
`,
  },
  {
    id: "mariadb",
    yaml: `services:
  mariadb:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_ROOT_PASSWORD: change-me
      MARIADB_DATABASE: app
    ports:
      - "127.0.0.1:3306:3306"
    volumes:
      - mariadb_data:/var/lib/mysql
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 10s
      timeout: 5s
      retries: 10
volumes:
  mariadb_data:
# source: https://hub.docker.com/_/mariadb
`,
  },
  {
    id: "mongo",
    yaml: `services:
  mongo:
    image: mongo:7
    restart: unless-stopped
    environment:
      MONGO_INITDB_ROOT_USERNAME: app
      MONGO_INITDB_ROOT_PASSWORD: change-me
    ports:
      - "127.0.0.1:27017:27017"
    volumes:
      - mongo_data:/data/db
    healthcheck:
      test: ["CMD-SHELL", "mongosh --quiet --eval 'db.adminCommand({ ping: 1 })'"]
      interval: 15s
      timeout: 5s
      retries: 5
volumes:
  mongo_data:
# source: https://hub.docker.com/_/mongo
`,
  },
  {
    id: "nginx",
    yaml: `services:
  nginx:
    image: nginx:1.27
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
    volumes:
      - nginx_html:/usr/share/nginx/html:ro
    healthcheck:
      test: ["CMD-SHELL", "wget -qO- http://127.0.0.1/ >/dev/null 2>&1 || exit 1"]
      interval: 10s
      timeout: 5s
      retries: 5
volumes:
  nginx_html:
# source: https://hub.docker.com/_/nginx
`,
  },
  {
    id: "wordpress",
    yaml: `services:
  wordpress:
    image: wordpress:6
    restart: unless-stopped
    environment:
      WORDPRESS_DB_HOST: db
      WORDPRESS_DB_USER: app
      WORDPRESS_DB_PASSWORD: change-me
      WORDPRESS_DB_NAME: app
    ports:
      - "127.0.0.1:8080:80"
    volumes:
      - wordpress_data:/var/www/html
    depends_on:
      db:
        condition: service_healthy
  db:
    image: mariadb:11
    restart: unless-stopped
    environment:
      MARIADB_ROOT_PASSWORD: change-me
      MARIADB_DATABASE: app
      MARIADB_USER: app
      MARIADB_PASSWORD: change-me
    volumes:
      - wordpress_db:/var/lib/mysql
    healthcheck:
      test: ["CMD", "healthcheck.sh", "--connect", "--innodb_initialized"]
      interval: 10s
      timeout: 5s
      retries: 10
volumes:
  wordpress_data:
  wordpress_db:
# source: https://hub.docker.com/_/wordpress
`,
  },
  {
    id: "rabbitmq",
    yaml: `services:
  rabbitmq:
    image: rabbitmq:3.13-management
    restart: unless-stopped
    environment:
      RABBITMQ_DEFAULT_USER: app
      RABBITMQ_DEFAULT_PASS: change-me
    ports:
      - "127.0.0.1:5672:5672"
      - "127.0.0.1:15672:15672"
    volumes:
      - rabbitmq_data:/var/lib/rabbitmq
    healthcheck:
      test: ["CMD", "rabbitmq-diagnostics", "-q", "ping"]
      interval: 15s
      timeout: 10s
      retries: 5
volumes:
  rabbitmq_data:
# source: https://hub.docker.com/_/rabbitmq
`,
  },
];

/** docker compose project names: lowercase, digits, `_ . -`, starting alnum. */
export function isValidComposeProject(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

/**
 * YAML of a template by id. One lookup for the opening of the editor and for the
 * select, so the select can never name a template whose text is missing from the
 * editor (which is what "New stack" used to do).
 */
function templateYaml(id: string): string {
  return COMPOSE_TEMPLATES.find((item) => item.id === id)?.yaml ?? "";
}

interface Stack {
  project: string;
  containers: DockerContainer[];
}

interface ComposePanelProps {
  distro: string;
  containers: DockerContainer[];
  /** Projects with a saved file, from the snapshot (see `compose` in the store). */
  savedProjects: string[];
  compose: ComposeTool;
  busy: boolean;
  onAction: (
    distro: string,
    project: string,
    action: ComposeActionName,
    legacy: boolean,
    removeVolumes?: boolean,
  ) => Promise<boolean>;
  onSave: (distro: string, project: string, content: string, legacy: boolean) => Promise<boolean>;
  onDelete: (distro: string, project: string) => Promise<boolean>;
}

export function DockerComposePanel({
  distro,
  containers,
  savedProjects,
  compose,
  busy,
  onAction,
  onSave,
  onDelete,
}: ComposePanelProps) {
  const { t } = useTranslation("docker");

  const stacks = useMemo<Stack[]>(() => {
    const map = new Map<string, DockerContainer[]>();
    for (const container of containers) {
      if (!container.composeProject) continue;
      const list = map.get(container.composeProject) ?? [];
      list.push(container);
      map.set(container.composeProject, list);
    }
    // Labels are the only way to find a running stack, and containers only exist
    // after `up`. Without the saved definitions a stack would vanish the moment
    // it was written — and reappear only when it was started.
    for (const project of savedProjects) {
      if (!map.has(project)) map.set(project, []);
    }
    return [...map.entries()]
      .map(([project, members]) => ({ project, containers: members }))
      .sort((a, b) => a.project.localeCompare(b.project));
  }, [containers, savedProjects]);

  const [editor, setEditor] = useState<{
    project: string;
    content: string;
    isNew: boolean;
    template: string;
    /**
     * `form` is the default: an ordinary change to an image tag or a port should not
     * require reading YAML, and it must not rewrite the parts of the file the user did
     * not touch. `yaml` is the full editor, always available.
     */
    mode: "form" | "yaml";
  } | null>(null);
  const [editorError, setEditorError] = useState<DockerError | null>(null);
  const [saving, setSaving] = useState(false);
  const [logsProject, setLogsProject] = useState<string | null>(null);
  const {
    lines: logLines,
    push: pushLog,
    flush: flushLog,
    clear: clearLog,
  } = useBatchedLines(2000, 80);
  const [logsError, setLogsError] = useState<DockerError | null>(null);
  const [logsLoading, setLogsLoading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);
  const sessionRef = useRef(0);
  const windowVisible = useWindowVisible();

  const closeLogs = useCallback(() => {
    if (sessionRef.current) {
      void dockerService.stopLogs(distro, sessionRef.current).catch(() => undefined);
      sessionRef.current = 0;
    }
    setLogsProject(null);
    setLogsLoading(false);
  }, [distro]);

  // Stream the compose logs while the modal is open and the window is shown —
  // same reason as the container logs: a minimised window should not keep
  // reading a follow stream nobody can see.
  useEffect(() => {
    if (!windowVisible || !logsProject) return;
    let disposed = false;
    let sawLine = false;
    const session = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    sessionRef.current = session;
    clearLog();
    setLogsError(null);
    setLogsLoading(true);
    dockerService
      .startComposeLogs(distro, logsProject, 200, compose.legacy, session, (event: LogsEvent) => {
        if (disposed) return;
        if (event.type === "line") {
          pushLog(event.data);
          if (!sawLine) {
            sawLine = true;
            flushLog();
            setLogsLoading(false);
          }
        } else if (event.type === "error") {
          flushLog();
          setLogsError(event.data);
          setLogsLoading(false);
        } else {
          flushLog();
          setLogsLoading(false);
        }
      })
      .then(() => {
        // Started: a stack with no log output yet sends nothing further, so
        // holding the spinner until the first line would never release it.
        if (!disposed) setLogsLoading(false);
      })
      .catch((raw) => {
        if (disposed) return;
        setLogsError(normalizeDockerError(raw));
        setLogsLoading(false);
      });
    return () => {
      disposed = true;
      void dockerService.stopLogs(distro, session).catch(() => undefined);
    };
  }, [distro, logsProject, compose.legacy, windowVisible, clearLog, pushLog, flushLog]);

  const openEditor = async (project: string) => {
    setEditorError(null);
    try {
      const content = await dockerService.composeRead(distro, project);
      setEditor({
        project,
        content: content ?? "",
        isNew: content === null,
        template: "",
        mode: "form",
      });
    } catch (raw) {
      setEditorError(normalizeDockerError(raw));
    }
  };

  const save = async () => {
    if (!editor) return;
    if (!isValidComposeProject(editor.project)) {
      setEditorError({
        kind: "invalidArgument",
        message: t("compose.projectHint"),
      });
      return;
    }
    setSaving(true);
    setEditorError(null);
    const ok = await onSave(distro, editor.project, editor.content, compose.legacy);
    setSaving(false);
    if (!ok) {
      setEditorError(useDockerStore.getState().error);
      return;
    }
    setEditor(null);
  };

  if (!compose.available) {
    return (
      <div className="module-card p-8 max-w-2xl mx-auto" data-testid="docker-compose-unavailable">
        <div className="flex items-start gap-3">
          <WarningIcon size="lg" className="text-theme-status-warning shrink-0 mt-0.5" />
          <div className="min-w-0">
            <h2 className="text-sm font-semibold text-theme-text-primary">{t("compose.unavailableTitle")}</h2>
            <p className="mt-1 text-xs text-theme-text-secondary break-words">{t("compose.unavailable")}</p>
            <pre className="mt-3 overflow-x-auto whitespace-pre rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] text-theme-text-secondary">
              {t("compose.unavailableCommands")}
            </pre>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4" data-testid="docker-stacks">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-xs font-mono text-theme-text-muted">
          <span>
            {compose.legacy ? "docker-compose" : "docker compose"}
            {compose.version ? ` ${compose.version}` : ""}
          </span>
        </div>
        <Button
          variant="primary"
          size="sm"
          disabled={busy}
          onClick={() => {
            setEditorError(null);
            // The select opens on "postgres", so the editor has to hold that
            // template's YAML: an empty textarea labelled with a template name
            // saves nothing, and Save is disabled until it has text.
            const template = "postgres";
            setEditor({ project: "", content: templateYaml(template), isNew: true, template, mode: "form" });
          }}
          data-testid="docker-compose-new"
        >
          {t("compose.new")}
        </Button>
      </div>

      {editorError && !editor && (
        <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
          <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${editorError.kind}`)}</span>
          <span className="text-theme-text-secondary break-words">{editorError.message}</span>
        </div>
      )}

      {stacks.length === 0 ? (
        <div className="module-card p-8 text-center text-sm text-theme-text-muted">{t("compose.empty")}</div>
      ) : (
        <div className="grid gap-3">
          {stacks.map((stack) => {
            const running = stack.containers.filter((container) => container.running).length;
            // Stacks discovered only through container labels may have been started from
            // any directory. Their Compose file is not the one this app knows how to read
            // or save, so do not offer actions/editor controls that would use a missing
            // `~/.wsl-ui/compose/<project>` path. The card stays visible for the container
            // list; management happens in the stack's original directory.
            const managed = savedProjects.includes(stack.project);
            return (
              <div key={stack.project} className="module-card p-4 space-y-3" data-testid={`docker-stack-${stack.project}`}>
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="text-sm font-semibold text-theme-text-primary truncate">{stack.project}</h3>
                    <p className="text-[11px] text-theme-text-muted">
                      {stack.containers.length === 0
                        ? t("compose.savedOnly")
                        : `${t("compose.containersCount", { count: stack.containers.length })} · ${t(
                            "compose.runningCount",
                            { count: running },
                          )}`}
                    </p>
                  </div>
                  {managed && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button variant="secondary" size="sm" disabled={busy} onClick={() => void onAction(distro, stack.project, "up", compose.legacy)} data-testid={`docker-stack-up-${stack.project}`}>
                      {t("compose.up")}
                    </Button>
                    <IconButton icon={<DownloadIcon size="sm" />} label={t("compose.pull")} variant="ghost" size="sm" disabled={busy} onClick={() => void onAction(distro, stack.project, "pull", compose.legacy)} data-testid={`docker-stack-pull-${stack.project}`} />
                    <IconButton icon={<StopIcon size="sm" />} label={t("compose.stop")} variant="ghost" size="sm" disabled={busy} onClick={() => void onAction(distro, stack.project, "stop", compose.legacy)} />
                    <IconButton icon={<RefreshIcon size="sm" />} label={t("compose.restart")} variant="ghost" size="sm" disabled={busy} onClick={() => void onAction(distro, stack.project, "restart", compose.legacy)} />
                    <IconButton icon={<LogsIcon size="sm" />} label={t("compose.logs")} variant="ghost" size="sm" disabled={busy} onClick={() => setLogsProject(stack.project)} />
                    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void openEditor(stack.project)} data-testid={`docker-stack-edit-${stack.project}`}>
                      {t("compose.edit")}
                    </Button>
                    <IconButton icon={<TrashIcon size="sm" />} label={t("compose.delete")} variant="ghost" colorScheme="red" size="sm" disabled={busy} onClick={() => setDeleteTarget(stack.project)} />
                  </div>
                  )}
                </div>
                {!managed && (
                  <p className="text-[11px] text-theme-text-muted" data-testid={`docker-stack-external-${stack.project}`}>
                    {t("compose.externalStackHint")}
                  </p>
                )}
                <div className="flex flex-wrap gap-1.5">
                  {stack.containers.map((container) => (
                    <span
                      key={container.id}
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-mono ${
                        container.running
                          ? "border-theme-status-success/30 bg-theme-status-success/10 text-theme-text-secondary"
                          : "border-theme-border-secondary text-theme-text-muted"
                      }`}
                    >
                      {container.composeService ?? container.name}
                    </span>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {editor && (
        <Modal isOpen onClose={() => setEditor(null)} size="xl" labelledBy="docker-compose-editor-title">
          <div className="flex max-h-[80vh] flex-col gap-3 overflow-hidden p-5">
            <div className="flex items-center justify-between">
              <h2 id="docker-compose-editor-title" className="text-sm font-semibold text-theme-text-primary">
                {editor.isNew ? t("compose.editorNewTitle") : t("compose.editorTitle", { project: editor.project })}
              </h2>
              <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={() => setEditor(null)} />
            </div>
            {editorError && (
              <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs" role="alert">
                <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${editorError.kind}`)}</span>
                <span className="text-theme-text-secondary break-words">{editorError.message}</span>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <Input
                size="sm"
                label={t("compose.project")}
                value={editor.project}
                disabled={!editor.isNew}
                placeholder="my-site"
                helperText={t("compose.projectHint")}
                onChange={(event) => setEditor({ ...editor, project: event.target.value })}
                data-testid="docker-compose-project"
              />
              {editor.isNew && (
                <Select
                  size="sm"
                  label={t("compose.template")}
                  value={editor.template}
                  onChange={(event) => {
                    const template = event.target.value;
                    setEditor({
                      ...editor,
                      template,
                      content: templateYaml(template),
                      project: editor.project || template,
                    });
                  }}
                  options={[
                    { value: "", label: t("compose.templateNone") },
                    ...COMPOSE_TEMPLATES.map((item) => ({ value: item.id, label: item.id })),
                  ]}
                />
              )}
            </div>
            <div className="flex items-center gap-1 border-b border-theme-border-primary pb-1">
              {(["form", "yaml"] as const).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => setEditor({ ...editor, mode: option })}
                  className={`rounded-md px-2.5 py-1 text-xs ${
                    editor.mode === option
                      ? "bg-theme-bg-tertiary text-theme-text-primary"
                      : "text-theme-text-muted hover:text-theme-text-secondary"
                  }`}
                  data-testid={`docker-compose-mode-${option}`}
                >
                  {t(`compose.mode.${option}`)}
                </button>
              ))}
              <span className="ml-auto text-[11px] text-theme-text-muted" data-testid="docker-compose-size">
                {t("compose.lineCount", { count: editor.content.split("\n").length })}
              </span>
            </div>
            {editor.mode === "yaml" ? (
              <textarea
                className="min-h-[42vh] flex-1 resize-y rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] leading-relaxed text-theme-text-secondary focus:outline-none focus:border-theme-border-accent"
                spellCheck={false}
                value={editor.content}
                placeholder={t("compose.contentPlaceholder")}
                onChange={(event) => setEditor({ ...editor, content: event.target.value })}
                data-testid="docker-compose-content"
              />
            ) : (
              <div className="min-h-0 flex-1 overflow-y-auto pr-1">
                <ComposeForm
                  content={editor.content}
                  disabled={saving || busy}
                  onChange={(content) => setEditor({ ...editor, content })}
                />
              </div>
            )}
            {editor.isNew && editor.template && (
              <p className="text-[11px] text-theme-text-muted">{t("compose.templateNote")}</p>
            )}
            <p className="text-[11px] text-theme-text-muted">{t("compose.saveNote")}</p>
            <div className="flex justify-end gap-2 border-t border-theme-border-primary pt-3">
              <Button variant="ghost" size="sm" onClick={() => setEditor(null)} disabled={saving}>
                {t("close")}
              </Button>
              <Button variant="primary" size="sm" onClick={() => void save()} disabled={saving || busy || !editor.content.trim()} data-testid="docker-compose-save">
                {saving ? t("compose.saving") : t("compose.save")}
              </Button>
            </div>
          </div>
        </Modal>
      )}

      {logsProject && (
        <Modal isOpen onClose={closeLogs} size="lg" labelledBy="docker-compose-logs-title">
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <h2 id="docker-compose-logs-title" className="text-sm font-semibold text-theme-text-primary">
                {t("compose.logsTitle", { project: logsProject })}
              </h2>
              <IconButton icon={<CloseIcon size="sm" />} label={t("close")} variant="ghost" size="sm" onClick={closeLogs} />
            </div>
            {logsError ? (
              <div className="rounded-md border border-theme-status-error/40 bg-theme-status-error/10 px-3 py-2 text-xs">
                <span className="font-mono uppercase text-theme-status-error mr-2">{t(`errorKind.${logsError.kind}`)}</span>
                <span className="text-theme-text-secondary break-words">{logsError.message}</span>
              </div>
            ) : logsLoading ? (
              <div className="flex items-center justify-center py-12">
                <LoadingSpinner size="md" label={t("loading")} />
              </div>
            ) : logLines.length === 0 ? (
              <p className="py-10 text-center text-xs text-theme-text-muted">{t("compose.logsEmpty")}</p>
            ) : (
              <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-all rounded-md border border-theme-border-primary bg-theme-bg-primary p-3 font-mono text-[11px] text-theme-text-secondary">
                {logLines.join("\n")}
              </pre>
            )}
          </div>
        </Modal>
      )}

      <ConfirmDialog
        isOpen={Boolean(deleteTarget)}
        title={t("compose.deleteTitle")}
        message={t("compose.deleteMessage", { project: deleteTarget ?? "" })}
        confirmLabel={t("compose.delete")}
        danger
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          const project = deleteTarget;
          setDeleteTarget(null);
          if (!project) return;
          void (async () => {
            const stopped = await onAction(distro, project, "down", compose.legacy);
            if (stopped) await onDelete(distro, project);
          })();
        }}
      />
    </div>
  );
}
