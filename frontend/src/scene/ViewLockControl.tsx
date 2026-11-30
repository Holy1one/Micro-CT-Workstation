import { LockSimple } from "@phosphor-icons/react";
import { useId, useState } from "react";
import { localize } from "../i18n";
import type { ViewLock } from "./types";

const VIEW_LOCK_KEY = "micro-ct-workstation.view-lock";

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
  const followsSample = value === "sample";
  return (
    <div className="scene-lock">
      <button
        className="scene-lock__switch"
        type="button"
        role="switch"
        aria-checked={followsSample}
        aria-describedby={id}
        onClick={() => onChange(followsSample ? "equipment" : "sample")}
      >
        <LockSimple className="scene-lock__icon" size={14} aria-hidden="true" />
        <span>{localize("Follow sample")}</span>
        <span className="switch-track" aria-hidden="true" />
      </button>
      <span className="scene-lock__tooltip" id={id} role="tooltip">
        <span><strong>{localize("On")}</strong>{" · "}{localize("Keep the sample fixed as the equipment turns around it")}</span>
        <span><strong>{localize("Off")}</strong>{" · "}{localize("Keep the equipment fixed as the sample turns")}</span>
      </span>
    </div>
  );
}
