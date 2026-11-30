import { LockSimple } from "@phosphor-icons/react";
import { useId, useState } from "react";
import { localize } from "../i18n";
import type { ViewLock } from "./types";

const VIEW_LOCK_KEY = "micro-ct-workstation.view-lock";
const OPTIONS = [
  ["equipment", "Follow equipment", "Keep the equipment fixed as the sample turns"],
  ["sample", "Follow sample", "Keep the sample fixed as the equipment turns around it"],
] as const;

export function useViewLock() {
  const [value, setValue] = useState<ViewLock>(() => {
    try {
      return localStorage.getItem(VIEW_LOCK_KEY) === "sample" ? "sample" : "equipment";
    } catch {
      return "equipment";
    }
  });
  function select(next: ViewLock) {
    setValue(next);
    try {
      localStorage.setItem(VIEW_LOCK_KEY, next);
    } catch {
      // The active session can still use the selected view.
    }
  }
  return [value, select] as const;
}

export function ViewLockControl({ value, onChange }: { value: ViewLock; onChange: (mode: ViewLock) => void }) {
  const id = useId();
  return (
    <div className="scene-lock" role="group" aria-label={localize("View lock")}>
      <LockSimple className="scene-lock__icon" size={14} aria-hidden="true" />
      {OPTIONS.map(([mode, label, tooltip]) => (
        <div className="scene-lock__segment" key={mode}>
          <button
            type="button"
            aria-pressed={value === mode}
            aria-describedby={`${id}-${mode}`}
            onClick={() => onChange(mode)}
          >
            {localize(label)}
          </button>
          <span className="scene-lock__tooltip" id={`${id}-${mode}`} role="tooltip">
            {localize(tooltip)}
          </span>
        </div>
      ))}
    </div>
  );
}
