import { useId, useLayoutEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useTranslation } from "react-i18next";
import type { Distribution } from "../types/distribution";
import { HelpIcon } from "./icons";

interface DistroCardHeadingProps {
  distro: Distribution;
  enabled: boolean;
  pending: boolean;
  disabled: boolean;
  onToggle: () => void;
}

type Hint = "name" | "help";

export function DistroCardHeading({ distro, enabled, pending, disabled, onToggle }: DistroCardHeadingProps) {
  const { t } = useTranslation("dashboard");
  const helpId = useId();
  const row = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState<{ hint: Hint; pinned: boolean } | null>(null);
  const [above, setAbove] = useState(false);
  const running = distro.state === "Running";

  useLayoutEffect(() => {
    const title = heading.current;
    if (!title) return;
    // The label and available space can change independently of the name.
    const measure = () => {
      const text = title.firstElementChild;
      const overflow = !!text && text.scrollWidth > text.clientWidth;
      setClipped(overflow);
      if (!overflow) setOpen(current => current?.hint === "name" ? null : current);
    };
    measure();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    observer?.observe(title);
    document.fonts?.addEventListener("loadingdone", measure);
    return () => {
      observer?.disconnect();
      document.fonts?.removeEventListener("loadingdone", measure);
    };
  }, [distro.name]);

  useLayoutEffect(() => {
    const anchor = row.current;
    const tip = panel.current;
    if (!open || !anchor || !tip) return;

    // The status bar sits outside the scrollable part of the dashboard.
    const viewport = anchor.closest("main");
    const position = () => {
      const bottom = viewport?.getBoundingClientRect().bottom ?? window.innerHeight;
      setAbove(anchor.getBoundingClientRect().bottom + tip.offsetHeight > bottom);
    };
    const dismiss = (event: PointerEvent) => {
      if (!anchor.contains(event.target as Node)) setOpen(null);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(null);
    };
    position();
    viewport?.addEventListener("scroll", position);
    window.addEventListener("resize", position);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      viewport?.removeEventListener("scroll", position);
      window.removeEventListener("resize", position);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);

  const trigger = (hint: Hint) => ({
    onPointerEnter(event: ReactPointerEvent<HTMLButtonElement>) {
      if (event.pointerType !== "touch" && !open?.pinned) setOpen({ hint, pinned: false });
    },
    onFocus: () => setOpen({ hint, pinned: false }),
    onBlur: () => setOpen(null),
    onClick: () => setOpen(current => current?.hint === hint && current.pinned ? null : { hint, pinned: true }),
  });

  return (
    <div
      ref={row}
      className="relative mb-3 flex items-center gap-2 @xs:mb-4 @xs:gap-3"
      onPointerLeave={() => {
        if (!open?.pinned && !row.current?.contains(document.activeElement)) setOpen(null);
      }}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2 @xs:gap-3">
        <div className={`status-indicator shrink-0 ${running ? "running" : ""}`}>
          <div className={`size-3 rounded-full transition-all ${running
            ? "bg-theme-status-running shadow-lg shadow-[rgba(var(--status-running-rgb),0.5)]"
            : "bg-theme-status-stopped"}`} />
        </div>
        <div className="min-w-0 flex-1">
          <h3 ref={heading} className="text-lg font-semibold text-theme-text-primary">
            {clipped ? (
              <button
                type="button"
                className="block w-full cursor-help truncate rounded-sm text-start focus-visible:outline-2 focus-visible:outline-theme-accent-primary"
                {...trigger("name")}
              >
                {distro.name}
              </button>
            ) : (
              <span className="block truncate">{distro.name}</span>
            )}
          </h3>
          <p className="mt-0.5 wrap-anywhere font-mono text-xs text-theme-text-muted">
            {distro.osInfo ? <span className="text-theme-text-secondary">{distro.osInfo}</span> : `WSL ${distro.version}`}
          </p>
        </div>
      </div>

      <div data-testid="keep-alive-control" className="flex max-w-[44%] shrink-0 flex-col items-center gap-1">
        <span className="text-center text-xs font-medium leading-3.5 text-theme-text-secondary @xs:leading-4">
          {t("card.keepAlive")}
        </span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            data-testid="keep-alive-help"
            aria-label={`${t("card.keepAlive")} — ${t("header:button.help")}`}
            aria-describedby={helpId}
            className="inline-flex size-6 items-center justify-center rounded-full text-theme-text-muted hover:bg-theme-bg-hover hover:text-theme-accent-primary focus-visible:outline-2 focus-visible:outline-theme-accent-primary"
            {...trigger("help")}
          >
            <HelpIcon size="sm" />
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label={t("card.keepAlive")}
            aria-describedby={helpId}
            aria-busy={pending}
            onClick={() => {
              setOpen(null);
              onToggle();
            }}
            disabled={disabled || pending}
            data-testid="keep-alive-toggle"
            className={`relative inline-flex items-center h-6 w-11 rounded-full transition-colors shrink-0 ${
              enabled ? "bg-theme-accent-primary" : "bg-theme-border-secondary"
            } ${disabled || pending ? "opacity-50 cursor-not-allowed" : "cursor-pointer"}`}
          >
            <span
              className={`inline-block w-4 h-4 rounded-full bg-white transition-transform ${
                enabled ? "translate-x-6 rtl:-translate-x-6" : "translate-x-1 rtl:-translate-x-1"
              }`}
            />
          </button>
        </div>
      </div>

      <div
        ref={panel}
        hidden={!open}
        className={`absolute ${above ? "bottom-full" : "top-full"} end-0 z-10 w-full wrap-anywhere rounded-lg border border-theme-accent-primary/40 bg-theme-bg-secondary px-3 py-2 text-start text-sm leading-snug text-theme-text-primary shadow-xl shadow-black/40`}
      >
        {open?.hint === "name" && <div role="tooltip" dir="auto">{distro.name}</div>}
        <div id={helpId} role="tooltip" hidden={open?.hint !== "help"}>{t("card.keepAliveTooltip")}</div>
      </div>
    </div>
  );
}
