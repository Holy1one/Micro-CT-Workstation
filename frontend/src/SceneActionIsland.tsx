import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { localize } from "./i18n";
import { LineIcon, type LineIconName } from "./icons";

interface SceneAction {
  label: string;
  icon: LineIconName;
  run: () => void;
  disabledReason?: string;
}

export function SceneActionIsland({ state, summary, detail, tone, actions }: {
  state: string;
  summary: string;
  detail: string;
  tone: string;
  actions: SceneAction[];
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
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
    <div ref={island} className="scene-island" data-open={open} style={{ "--islandRows": actions.length } as CSSProperties}>
      <button
        ref={toggle}
        type="button"
        className={`scene-island__toggle ${tone}`}
        aria-expanded={open}
        aria-controls={menuId}
        aria-haspopup="menu"
        aria-label={localize(open ? `Close scene actions. Feedback state: ${state}.` : `Open scene actions. Feedback state: ${state}.`)}
        title={localize(detail)}
        onClick={() => open ? close() : setOpen(true)}
      >
        <span className="scene-island__ring"><LineIcon name={state === "UNKNOWN" ? "question" : "pulse"} size={20} /></span>
        {state === "UNKNOWN" && <span className="scene-island__unknown" aria-hidden="true">{localize("Unknown")}</span>}
      </button>
      <div className="scene-island__content" inert={!open}>
        <div className="scene-island__status" role="status" title={localize(detail)}>
          <div>{localize("Feedback state")} <strong className={tone}>{localize(state)}</strong></div>
          <div className="scene-island__summary">{localize(summary)}</div>
        </div>
        <div ref={menu} id={menuId} role="menu" aria-label={localize("Scene actions")} onKeyDown={moveFocus}>
          {actions.map(({ label, icon, run, disabledReason }, index) => {
            const reasonId = `${menuId}-reason-${index}`;
            return (
              <button
                key={label}
                type="button"
                role="menuitem"
                className="scene-island__row"
                style={{ "--islandRow": index } as CSSProperties}
                aria-disabled={disabledReason ? true : undefined}
                aria-label={localize(label)}
                aria-describedby={disabledReason ? reasonId : undefined}
                title={disabledReason ? localize(disabledReason) : undefined}
                onClick={() => {
                  if (disabledReason) return;
                  close();
                  run();
                }}
              >
                <LineIcon name={icon} size={20} />
                <span className="scene-island__item-text">
                  <span>{localize(label)}</span>
                  {disabledReason && <span id={reasonId} className="scene-island__reason">{localize(disabledReason)}</span>}
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
