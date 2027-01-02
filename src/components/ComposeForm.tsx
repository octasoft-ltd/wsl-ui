/**
 * The Compose form view: services, ports, volumes, environment and networks edited as
 * fields, with the YAML text kept as the other mode of the same document.
 *
 * The point of the form is not convenience, it is that an ordinary edit stops being a
 * rewrite. Before this, "helpful" actions had to regenerate the whole file, which is how
 * a preset button could replace a working mirror list with a placeholder and how a stray
 * save could drop a `deploy:` block the app never showed. Every mutation here goes
 * through `composeModel`, which parses the current text, replaces one node and returns the
 * text — so comments, key order and every field it does not show survive. Where a section
 * holds a setting no row can show (a mount's `bind.propagation`, a network's `aliases`,
 * an inherited variable's absence), the model reports it as a conflict and the control is
 * switched off rather than rewriting the section through them.
 *
 * Where a value cannot be represented as a field, the form says so and disables that one
 * input (`conflicts`) rather than showing it empty and writing something else over it.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, IconButton } from "./ui/Button";
import { Checkbox, Input, Select } from "./ui/Input";
import { StringListField } from "./ui/ListField";
import { TrashIcon, WarningIcon } from "./icons";
import {
  addService,
  emptyEnvRow,
  emptyPortRow,
  emptyVolumeRow,
  hasService,
  isValidServiceName,
  parseCompose,
  removeService,
  setProjectName,
  setProjectResource,
  setServiceCommandArgs,
  setServiceEnvironment,
  setServiceField,
  setServiceNetworks,
  setServicePorts,
  setServiceVolumes,
  type ComposeServiceView,
} from "./composeModel";

const RESTART_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "engineConfig.option.unset" },
  { value: "no", label: "create.restartNo" },
  { value: "always", label: "create.restartAlways" },
  { value: "on-failure", label: "create.restartOnFailure" },
  { value: "unless-stopped", label: "create.restartUnlessStopped" },
];
const PROTOCOLS = ["tcp", "udp"];

/**
 * Rows the user is typing must not be thrown away because they are still incomplete:
 * a half-entered port has no place in the file, so the file holds only the useful rows
 * while this view keeps the whole list. When the file changes for a reason the form did
 * not cause — an edit in the YAML tab — the draft is replaced by what the file says.
 */
function useRowList<T>(
  derived: T[],
  write: (rows: T[]) => void,
  isBlank: (row: T) => boolean,
) {
  const [rows, setRows] = useState<T[]>(derived);
  const derivedKey = JSON.stringify(derived);
  const echoed = useRef(derivedKey);
  useEffect(() => {
    if (derivedKey === echoed.current) return;
    echoed.current = derivedKey;
    setRows(derived);
    // `derived` is re-created by the parse on every render; the stringified key is its
    // identity, which is the thing that decides whether the draft is still current.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [derivedKey]);
  const update = (next: T[]) => {
    const useful = next.filter((row) => !isBlank(row));
    echoed.current = JSON.stringify(useful);
    setRows(next);
    write(useful);
  };
  return [rows, update] as const;
}

interface ArgRow {
  value: string;
  /**
   * Existing arguments and rows the user has started typing belong to argv; a freshly
   * added untouched row is only a draft and is not written until it gets a value.
   */
  committed: boolean;
}

function useArgRows(values: string[], write: (args: string[]) => void) {
  const [rows, setRows] = useState<ArgRow[]>(() =>
    values.map((value) => ({ value, committed: true })),
  );
  const derivedKey = JSON.stringify(values);
  const echoed = useRef(derivedKey);
  useEffect(() => {
    if (derivedKey === echoed.current) return;
    echoed.current = derivedKey;
    setRows(values.map((value) => ({ value, committed: true })));
    // `values` is re-created by the parse on every render; its stringified form is the
    // identity that tells us whether an external edit (YAML tab) replaced the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [derivedKey]);
  const update = (next: ArgRow[]) => {
    const committed = next.filter((row) => row.committed).map((row) => row.value);
    const nextKey = JSON.stringify(committed);
    setRows(next);
    if (nextKey === echoed.current) return;
    echoed.current = nextKey;
    write(committed);
  };
  return [rows, update] as const;
}

function ConflictNote({ fields }: { fields: string[] }) {
  const { t } = useTranslation("docker");
  return (
    <p
      className="flex items-start gap-1.5 rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-2.5 py-1.5 text-[11px] text-theme-text-secondary"
      data-testid="compose-conflict"
    >
      <WarningIcon size="sm" className="mt-0.5 shrink-0 text-theme-status-warning" />
      <span>{t("compose.formConflicts", { keys: fields.join(", ") })}</span>
    </p>
  );
}

/** Edit one field of a row; the other rows are written back untouched. */
function patchRow<T>(rows: T[], index: number, patch: Partial<T>): T[] {
  return rows.map((row, i) => (i === index ? { ...row, ...patch } : row));
}

/**
 * An argv editor. The shared list control is wrong here on purpose-built grounds: it
 * refuses duplicates (an address list should; `--header a --header b` is a normal command)
 * and it trims the draft on add (a command argument must keep its spaces — `sleep ` trimmed
 * to `sleep` turns the next characters into `sleep7200`). This one allows repeats, writes the
 * strings exactly as typed, and holds an unfinished row in the draft instead of the file.
 */
function ArgumentList({
  name,
  label,
  values,
  disabled,
  onChange,
  addLabel,
  removeLabel,
}: {
  name: string;
  label: string;
  values: string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
  addLabel: string;
  removeLabel: string;
}) {
  const [rows, update] = useArgRows(values, onChange);
  return (
    <div className="space-y-1.5" data-testid={`compose-arguments-${name}`}>
      <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">{label}</p>
      {rows.map((row, index) => (
        <div key={index} className="flex items-center gap-2" data-testid={`compose-arg-${name}-${index}`}>
          <Input
            size="sm"
            className="flex-1"
            value={row.value}
            disabled={disabled}
            spellCheck={false}
            onChange={(event) =>
              update(
                rows.map((item, i) =>
                  i === index
                    ? {
                        value: event.target.value,
                        // Clearing a committed argument keeps it as a real empty argv
                        // entry; clearing an untouched draft just makes it a draft again.
                        committed: item.committed || event.target.value !== "",
                      }
                    : item,
                ),
              )
            }
            data-testid={`compose-arg-value-${name}-${index}`}
          />
          <IconButton
            icon={<TrashIcon size="sm" />}
            label={removeLabel}
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => update(rows.filter((_, i) => i !== index))}
            data-testid={`compose-arg-remove-${name}-${index}`}
          />
        </div>
      ))}
      <Button
        variant="secondary"
        size="sm"
        disabled={disabled}
        onClick={() => update([...rows, { value: "", committed: false }])}
        data-testid={`compose-arg-add-${name}`}
      >
        {addLabel}
      </Button>
    </div>
  );
}

interface ServiceCardProps {
  service: ComposeServiceView;
  content: string;
  disabled: boolean;
  onChange: (next: string) => void;
}

function ServiceCard({ service, content, disabled, onChange }: ServiceCardProps) {
  const { t } = useTranslation("docker");
  const locked = service.conflicts.includes("service");
  const blocked = (field: string) => disabled || locked || service.conflicts.includes(field);

  const ports = useRowList(service.ports, (rows) => onChange(setServicePorts(content, service.name, rows)), (row) => !row.container.trim());
  const volumes = useRowList(service.volumes, (rows) => onChange(setServiceVolumes(content, service.name, rows)), (row) => !row.target.trim());
  const env = useRowList(service.environment, (rows) => onChange(setServiceEnvironment(content, service.name, rows, service.envStyle)), (row) => !row.key.trim());
  return (
    <div
      className="space-y-3 rounded-md border border-theme-border-primary bg-theme-bg-secondary/40 p-3"
      data-testid={`compose-service-${service.name}`}
    >
      <div className="flex items-center justify-between gap-2">
        <p className="min-w-0 truncate font-mono text-xs font-semibold text-theme-text-primary">
          {service.name}
        </p>
        <div className="flex items-center gap-2">
          {service.unmodelled.length > 0 && (
            <span className="text-[11px] text-theme-text-muted" data-testid={`compose-yaml-only-${service.name}`}>
              {t("compose.formYamlOnly", { keys: service.unmodelled.join(", ") })}
            </span>
          )}
          <IconButton
            icon={<TrashIcon size="sm" />}
            label={t("compose.removeService")}
            variant="ghost"
            colorScheme="red"
            size="sm"
            disabled={disabled || locked}
            onClick={() => onChange(removeService(content, service.name))}
            data-testid={`compose-remove-service-${service.name}`}
          />
        </div>
      </div>

      {locked && <ConflictNote fields={[t("compose.field.service")]} />}

      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          size="sm"
          label={t("create.image")}
          value={service.image}
          disabled={blocked("image")}
          placeholder="nginx:1.27"
          onChange={(event) =>
            onChange(setServiceField(content, service.name, "image", event.target.value))
          }
          data-testid={`compose-image-${service.name}`}
        />
        <Select
          size="sm"
          label={t("create.restart")}
          value={service.restart}
          disabled={blocked("restart")}
          onChange={(event) =>
            onChange(setServiceField(content, service.name, "restart", event.target.value))
          }
          options={RESTART_OPTIONS.map((option) => ({
            value: option.value,
            label: t(option.label),
          }))}
        />
      </div>

      {service.commandStyle === "list" ? (
        <ArgumentList
          name={service.name}
          label={t("compose.field.command")}
          values={service.commandArgs}
          disabled={blocked("command")}
          addLabel={t("create.addCommandArg")}
          removeLabel={t("create.removeRow")}
          onChange={(args) => onChange(setServiceCommandArgs(content, service.name, args))}
        />
      ) : (
        <Input
          size="sm"
          label={t("compose.field.command")}
          value={service.command}
          disabled={blocked("command")}
          placeholder="redis-server --appendonly yes"
          onChange={(event) =>
            onChange(setServiceField(content, service.name, "command", event.target.value))
          }
          data-testid={`compose-command-${service.name}`}
        />
      )}

      {service.conflicts.length > 0 && !locked && <ConflictNote fields={service.conflicts} />}

      <div className="space-y-1.5">
        <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
          {t("create.ports")}
        </p>
        {ports[0].map((row, index) => (
          <div key={index} className="flex items-end gap-2" data-testid={`compose-port-row-${service.name}-${index}`}>
            <Input
              size="sm"
              className="w-32"
              label={index === 0 ? t("create.hostIp") : undefined}
              value={row.hostIp}
              disabled={blocked("ports")}
              placeholder="127.0.0.1"
              onChange={(event) => ports[1](patchRow(ports[0], index, { hostIp: event.target.value }))}
            />
            <Input
              size="sm"
              className="w-28"
              label={index === 0 ? t("create.hostPort") : undefined}
              value={row.host}
              disabled={blocked("ports")}
              placeholder="8080"
              inputMode="numeric"
              onChange={(event) => ports[1](patchRow(ports[0], index, { host: event.target.value }))}
            />
            <Input
              size="sm"
              className="w-28"
              label={index === 0 ? t("create.containerPort") : undefined}
              value={row.container}
              disabled={blocked("ports")}
              placeholder="80"
              inputMode="numeric"
              onChange={(event) => ports[1](patchRow(ports[0], index, { container: event.target.value }))}
            />
            <Select
              size="sm"
              className="w-24"
              label={index === 0 ? t("create.protocol") : undefined}
              value={row.protocol}
              disabled={blocked("ports")}
              onChange={(event) => ports[1](patchRow(ports[0], index, { protocol: event.target.value }))}
              options={PROTOCOLS.map((protocol) => ({ value: protocol, label: protocol }))}
            />
            <IconButton
              icon={<TrashIcon size="sm" />}
              label={t("create.removeRow")}
              variant="ghost"
              size="sm"
              disabled={blocked("ports")}
              onClick={() => ports[1](ports[0].filter((_, i) => i !== index))}
              data-testid={`compose-remove-port-${service.name}-${index}`}
            />
          </div>
        ))}
        <Button
          variant="secondary"
          size="sm"
          disabled={blocked("ports")}
          onClick={() => ports[1]([...ports[0], emptyPortRow()])}
          data-testid={`compose-add-port-${service.name}`}
        >
          {t("create.addPort")}
        </Button>
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
          {t("create.mounts")}
        </p>
        {volumes[0].map((row, index) => (
          <div key={index} className="flex items-end gap-2">
            <Input
              size="sm"
              className="flex-1"
              label={index === 0 ? t("compose.field.source") : undefined}
              value={row.source}
              disabled={blocked("volumes")}
              placeholder="data"
              onChange={(event) =>
                volumes[1](
                  volumes[0].map((item, i) =>
                    i === index ? { ...item, source: event.target.value } : item,
                  ),
                )
              }
            />
            <Input
              size="sm"
              className="flex-1"
              label={index === 0 ? t("create.targetPath") : undefined}
              value={row.target}
              disabled={blocked("volumes")}
              placeholder="/var/lib/data"
              onChange={(event) =>
                volumes[1](
                  volumes[0].map((item, i) =>
                    i === index ? { ...item, target: event.target.value } : item,
                  ),
                )
              }
            />
            <Checkbox
              label={t("create.readOnly")}
              checked={row.readOnly}
              disabled={blocked("volumes")}
              onChange={(event) =>
                volumes[1](
                  volumes[0].map((item, i) =>
                    i === index ? { ...item, readOnly: event.target.checked } : item,
                  ),
                )
              }
            />
            <IconButton
              icon={<TrashIcon size="sm" />}
              label={t("create.removeRow")}
              variant="ghost"
              size="sm"
              disabled={blocked("volumes")}
              onClick={() => volumes[1](volumes[0].filter((_, i) => i !== index))}
              data-testid={`compose-remove-volume-${service.name}-${index}`}
            />
          </div>
        ))}
        <Button
          variant="secondary"
          size="sm"
          disabled={blocked("volumes")}
          onClick={() => volumes[1]([...volumes[0], emptyVolumeRow()])}
          data-testid={`compose-add-volume-${service.name}`}
        >
          {t("create.addMount")}
        </Button>
      </div>

      <div className="space-y-1.5">
        <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
          {t("create.env")}
        </p>
        {env[0].map((row, index) => (
          <div key={index} className="flex items-end gap-2">
            <Input
              size="sm"
              className="flex-1"
              label={index === 0 ? t("compose.field.variable") : undefined}
              value={row.key}
              disabled={blocked("environment")}
              placeholder="POSTGRES_DB"
              onChange={(event) =>
                env[1](
                  env[0].map((item, i) =>
                    i === index ? { ...item, key: event.target.value } : item,
                  ),
                )
              }
            />
            <Input
              size="sm"
              className="flex-1"
              label={index === 0 ? t("compose.field.value") : undefined}
              value={row.value}
              disabled={blocked("environment") || row.inherited}
              placeholder="app"
              onChange={(event) =>
                env[1](
                  env[0].map((item, i) =>
                    i === index ? { ...item, value: event.target.value } : item,
                  ),
                )
              }
            />
            <Checkbox
              label={t("compose.field.inherit")}
              checked={row.inherited}
              disabled={blocked("environment")}
              onChange={(event) =>
                env[1](
                  env[0].map((item, i) =>
                    i === index ? { ...item, inherited: event.target.checked } : item,
                  ),
                )
              }
            />
            <IconButton
              icon={<TrashIcon size="sm" />}
              label={t("create.removeRow")}
              variant="ghost"
              size="sm"
              disabled={blocked("environment")}
              onClick={() => env[1](env[0].filter((_, i) => i !== index))}
              data-testid={`compose-remove-env-${service.name}-${index}`}
            />
          </div>
        ))}
        <Button
          variant="secondary"
          size="sm"
          disabled={blocked("environment")}
          onClick={() => env[1]([...env[0], emptyEnvRow()])}
          data-testid={`compose-add-env-${service.name}`}
        >
          {t("create.addEnv")}
        </Button>
      </div>

      <StringListField
        name={`networks-${service.name}`}
        label={t("create.networks")}
        values={service.networks}
        placeholder="frontend"
        disabled={blocked("networks")}
        addLabel={t("create.networkAdd")}
        removeLabel={t("create.removeRow")}
        onChange={(names) => onChange(setServiceNetworks(content, service.name, names))}
      />
    </div>
  );
}

function AddService({
  content,
  disabled,
  onChange,
}: {
  content: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation("docker");
  const [name, setName] = useState("");
  const [image, setImage] = useState("");
  // Two ways this control could change a service the user did not mean to touch: an
  // existing name writes straight through to that service's image, and an empty image
  // used to be filled in with a default nobody chose.
  const shaped = isValidServiceName(name);
  const taken = name.trim() !== "" && shaped && hasService(content, name.trim());
  const valid = shaped && !taken && image.trim() !== "";
  const nameError =
    name && !shaped
      ? t("compose.serviceNameHint")
      : taken
        ? t("compose.serviceNameTaken")
        : undefined;
  return (
    <div className="space-y-1.5 rounded-md border border-dashed border-theme-border-primary p-3">
      <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">
        {t("compose.addServiceHeading")}
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <Input
          size="sm"
          className="w-44"
          label={t("compose.field.service")}
          value={name}
          disabled={disabled}
          placeholder="worker"
          error={nameError}
          onChange={(event) => setName(event.target.value)}
          data-testid="compose-new-service-name"
        />
        <Input
          size="sm"
          className="w-52"
          label={t("create.image")}
          value={image}
          disabled={disabled}
          placeholder="node:22"
          onChange={(event) => setImage(event.target.value)}
          data-testid="compose-new-service-image"
        />
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled || !valid}
          onClick={() => {
            onChange(addService(content, name, image));
            setName("");
            setImage("");
          }}
          data-testid="compose-add-service"
        >
          {t("compose.addService")}
        </Button>
      </div>
    </div>
  );
}

/**
 * List-of-names editing for the two top-level sections, translated into one call per
 * change so the text stays the single source of truth.
 */
function syncResources(
  content: string,
  kind: "volume" | "network",
  current: string[],
  next: string[],
): string {
  if (
    current.length === next.length &&
    current.every((name, index) => name === next[index])
  ) {
    return content;
  }
  let text = content;
  for (const name of current) {
    if (!next.includes(name)) text = setProjectResource(text, kind, name, false);
  }
  for (const name of next) {
    if (!current.includes(name)) text = setProjectResource(text, kind, name, true);
  }
  return text;
}

export function ComposeForm({
  content,
  disabled,
  onChange,
}: {
  content: string;
  disabled: boolean;
  onChange: (next: string) => void;
}) {
  const { t } = useTranslation("docker");
  const model = useMemo(() => parseCompose(content), [content]);

  if (model.error) {
    return (
      <div className="space-y-2">
        <p className="rounded-md border border-theme-status-warning/40 bg-theme-status-warning/10 px-3 py-2 text-xs text-theme-text-secondary">
          {model.error === "notAMapping"
            ? t("compose.formNotAMapping")
            : t("compose.formInvalid")}
        </p>
        <textarea
          className="min-h-[42vh] w-full flex-1 resize-y rounded-md border border-theme-border-primary bg-theme-bg-primary px-3 py-2 font-mono text-[11px] leading-relaxed text-theme-text-secondary focus:outline-none focus:border-theme-border-accent"
          spellCheck={false}
          value={content}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          data-testid="docker-compose-content"
        />
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="compose-form">
      <p className="text-[11px] text-theme-text-muted">{t("compose.formHelp")}</p>

      <div className="grid gap-3 sm:grid-cols-2">
        <Input
          size="sm"
          label={t("compose.composeProjectName")}
          value={model.projectName}
          disabled={disabled}
          placeholder="blog"
          helperText={t("compose.composeProjectHint")}
          onChange={(event) => onChange(setProjectName(content, event.target.value))}
          data-testid="compose-project-name"
        />
      </div>

      {model.unmodelled.length > 0 && (
        <p className="text-[11px] text-theme-text-muted" data-testid="compose-yaml-only-top">
          {t("compose.formYamlOnly", { keys: model.unmodelled.join(", ") })}
        </p>
      )}

      {model.services.length === 0 && (
        <p className="rounded-md border border-theme-border-primary px-3 py-4 text-center text-xs text-theme-text-muted">
          {t("compose.formEmpty")}
        </p>
      )}

      {model.services.map((service) => (
        <ServiceCard
          key={service.name}
          service={service}
          content={content}
          disabled={disabled}
          onChange={onChange}
        />
      ))}

      <AddService content={content} disabled={disabled} onChange={onChange} />

      <div className="grid gap-3 sm:grid-cols-2">
        <StringListField
          name="project-volumes"
          label={t("compose.field.volumeNames")}
          values={model.volumeNames}
          placeholder="data"
          disabled={disabled}
          addLabel={t("compose.addVolume")}
          removeLabel={t("create.removeRow")}
          lockValues
          lockHint={t("compose.resourceNameLockedHint")}
          onChange={(names) => onChange(syncResources(content, "volume", model.volumeNames, names))}
        />
        <StringListField
          name="project-networks"
          label={t("compose.field.networkNames")}
          values={model.networkNames}
          placeholder="frontend"
          disabled={disabled}
          addLabel={t("create.networkAdd")}
          removeLabel={t("create.removeRow")}
          lockValues
          lockHint={t("compose.resourceNameLockedHint")}
          onChange={(names) => onChange(syncResources(content, "network", model.networkNames, names))}
        />
      </div>
    </div>
  );
}
