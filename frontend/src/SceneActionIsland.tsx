import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { localize } from "./i18n";
import { LineIcon, SceneActionIcon, type SceneActionIconName } from "./icons";
import { englishDisplayText } from "./engine/native-labels";

interface SceneAction {
  id: "home" | "play" | "restore" | "stop";
  label: string;
  icon: SceneActionIconName | "pause";
  hint: string;
  run: () => void;
  disabledReason?: string | null;
}

export function SceneActionIsland({ state, detail, tone, progress, actions }: {
  state: string;
  detail: string;
  tone: string;
  progress: number | null;
  actions: SceneAction[];
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const showProgress = !open && progress !== null;
  const status = localize(state);
  const statusDetail = localize(detail);
  const statusLabel = statusDetail ? `${status} · ${statusDetail}` : status;
  const actionLabels = actions.map(({ label }) => localize(label));
  const labelSizingText = actionLabels.join("\n");
  const toggleLabel = localize(open ? `Close scene actions. Feedback state: ${state}.` : `Open scene actions. Feedback state: ${state}.`);
  const stateRing = <span className="scene-island__ring" aria-hidden="true"><LineIcon name={state === "UNKNOWN" ? "question" : "pulse"} size={20} /></span>;
  const island = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const close = useCallback(() => {
    toggle.current?.focus({ preventScroll: true });
    setOpen(false);
  }, []);

  useLayoutEffect(() => {
    if (open) menu.current?.querySelector<HTMLButtonElement>("[role='menuitem']")?.focus({ preventScroll: true });
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismissOutside = (event: MouseEvent) => {
      if (event.target instanceof Node && !island.current?.contains(event.target)) close();
    };
    const dismissOnEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      close();
    };
    document.addEventListener("click", dismissOutside, true);
    window.addEventListener("keydown", dismissOnEscape, true);
    window.addEventListener("blur", close);
    return () => {
      document.removeEventListener("click", dismissOutside, true);
      window.removeEventListener("keydown", dismissOnEscape, true);
      window.removeEventListener("blur", close);
    };
  }, [open, close]);

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    const keys = ["ArrowDown", "ArrowUp", "Home", "End"];
    if (!keys.includes(event.key)) return;
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role='menuitem']"));
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
      : (current + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
    event.preventDefault();
    items[next]?.focus({ preventScroll: true });
  }

  return (
    <div
      ref={island}
      className="scene-island"
      data-open={open}
      style={{ "--islandRows": actions.length } as CSSProperties}
      onBlur={event => {
        if (!open || event.currentTarget.contains(event.relatedTarget)) return;
        if (event.relatedTarget) setOpen(false);
        else close();
      }}
    >
      <button
        ref={toggle}
        type="button"
        className={`scene-island__toggle ${tone}`}
        aria-expanded={open}
        aria-controls={menuId}
        aria-haspopup="menu"
        aria-label={[toggleLabel, showProgress && `${progress}%`, statusDetail].filter(Boolean).join(" ")}
        title={statusLabel}
        onClick={() => open ? close() : setOpen(true)}
      >
        {showProgress ? <span className="scene-island__ring scene-island__ring--progress" aria-hidden="true">
          <svg className="scene-island__progress-arc" viewBox="0 0 42 42" strokeWidth="2">
            <circle cx="21" cy="21" r="19" />
            <circle cx="21" cy="21" r="19" pathLength="100" strokeDasharray={`${progress} 100`} />
          </svg>
          {`${progress}%`}
        </span> : !open && stateRing}
        {!open && state === "UNKNOWN" && <span className="scene-island__unknown" aria-hidden="true">{localize("Unknown")}</span>}
      </button>
      <div className="scene-island__content" inert={!open}>
        <div className={`scene-island__status ${tone}`} role="status" title={statusLabel} aria-label={statusLabel}>
          {open && stateRing}
          <strong>{status}</strong>
        </div>
        <div ref={menu} id={menuId} role="menu" aria-label={localize("Scene actions")} onKeyDown={moveFocus}>
          {actions.map(({ id, icon, hint, run, disabledReason }, index) => {
            const label = actionLabels[index];
            const reasonId = `${menuId}-reason-${index}`;
            const reason = disabledReason && localize(englishDisplayText(disabledReason));
            return (
              <button
                key={id}
                type="button"
                role="menuitem"
                className="scene-island__row"
                data-action={id}
                style={{ "--islandRow": index } as CSSProperties}
                aria-disabled={disabledReason ? true : undefined}
                aria-label={label}
                aria-describedby={disabledReason ? reasonId : undefined}
                title={reason || localize(englishDisplayText(hint))}
                onClick={() => {
                  if (disabledReason) return;
                  close();
                  run();
                }}
              >
                {icon === "pause"
                  ? <LineIcon className="scene-island__row-icon" name="pause" size={20} />
                  : <SceneActionIcon className="scene-island__row-icon" name={icon} />}
                <span className="scene-island__row-label" data-labels={labelSizingText}><span>{label}</span></span>
                {reason && <span id={reasonId} className="sr-only">{reason}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
