/**
 * Shared list row for the configuration forms: entries you can edit, delete and add.
 *
 * Both Docker forms need it — registry mirrors and DNS in daemon.json, network names on
 * a Compose service. It lives here rather than in either panel so the two surfaces behave
 * the same: an empty draft never appends, a duplicate is ignored instead of added, and the
 * row is keyed by value+index so editing one field cannot move another.
 */
import { useState } from "react";
import { Button, IconButton } from "./Button";
import { Input } from "./Input";
import { TrashIcon } from "../icons";

/**
 * Add a value to a list field without touching what is already there. This is what the
 * old daemon.json preset buttons should have done: they assigned a placeholder over the
 * user's real values. Trim, ignore empties, ignore duplicates — appending twice must not
 * repeat an entry.
 */
export function appendList(list: string[], value: string): string[] {
  const item = value.trim();
  if (!item || list.includes(item)) return list;
  return [...list, item];
}

export function StringListField({
  name,
  label,
  values,
  placeholder,
  onChange,
  addLabel,
  removeLabel,
  disabled,
  lockValues = false,
  lockHint,
}: {
  name: string;
  label: string;
  values: string[];
  placeholder: string;
  onChange: (next: string[]) => void;
  addLabel: string;
  removeLabel: string;
  disabled: boolean;
  /** Existing values cannot be renamed safely (the form has no way to update every
   * reference and preserve the entry's unmodelled settings); they can still be removed
   * and new values added. */
  lockValues?: boolean;
  lockHint?: string;
}) {
  const [draft, setDraft] = useState("");
  return (
    <div className="space-y-1.5" data-testid={`docker-list-${name}`}>
      <p className="text-[11px] font-mono uppercase tracking-wider text-theme-text-muted">{label}</p>
      {values.map((value, index) => (
        // Keyed by position, not by value: keying on the text means the first keystroke
        // changes the key, React replaces the row, and the input the user is typing in
        // loses focus after every character.
        <div key={index} className="flex items-center gap-2">
          <Input
            size="sm"
            className="flex-1"
            value={value}
            disabled={disabled || lockValues}
            onChange={(event) =>
              onChange(values.map((item, i) => (i === index ? event.target.value : item)))
            }
            data-testid={`docker-list-${name}-value-${index}`}
          />
          <IconButton
            icon={<TrashIcon size="sm" />}
            label={removeLabel}
            variant="ghost"
            size="sm"
            disabled={disabled}
            onClick={() => onChange(values.filter((_, i) => i !== index))}
            data-testid={`docker-list-${name}-remove-${index}`}
          />
        </div>
      ))}
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          className="flex-1"
          value={draft}
          placeholder={placeholder}
          disabled={disabled}
          onChange={(event) => setDraft(event.target.value)}
          data-testid={`docker-list-${name}-draft`}
        />
        <Button
          variant="secondary"
          size="sm"
          disabled={disabled || !draft.trim()}
          onClick={() => {
            onChange(appendList(values, draft));
            setDraft("");
          }}
          data-testid={`docker-list-${name}-add`}
        >
          {addLabel}
        </Button>
      </div>
      {lockHint && <p className="text-[11px] text-theme-text-muted">{lockHint}</p>}
    </div>
  );
}
