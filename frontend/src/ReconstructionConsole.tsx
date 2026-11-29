import { localize } from "./i18n";
/** Compact reconstruction controls; events are supplied by the domain console log. */
import { englishDisplayText } from "./engine/native-labels";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { LineIcon } from "./icons";
import type { CSSProperties, MouseEvent } from "react";
import type { DeviceOperation, ReconstructionMethodId, ReconstructionOptions, WorkstationView } from "./engine/types";
import { chooseMaterialCalibration, isDesktopRuntime, openReconstructionPluginFolder } from "./platform/desktopPaths";
import { WorkstationDialog } from "./WorkstationDialog";

export function formatProjectRemainingTime(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return "Estimating remaining time…";
  if (seconds <= 10) return "Finishing soon…";
  return `About ${Math.ceil(seconds / 10) * 10}s remaining`;
}
export function ReconstructionConsole({ ws, projectOperation = null, openingProject = false, centerView, volumeReady, volume3DAvailable, busy, stale, volumeMode, onVolumeMode, onResetVolume, onOpenReconstruction, onShowEquipment, onStartReconstruction, cardGateReason = null, onOpenProject, openProjectReason }: { ws: WorkstationView; projectOperation?: DeviceOperation | null; openingProject?: boolean; centerView: string; volumeReady: boolean; volume3DAvailable: boolean; busy: boolean; stale: boolean; volumeMode: "mip" | "opacity"; onVolumeMode: (mode: "mip" | "opacity") => void; onResetVolume: () => void; onOpenReconstruction: () => void; onShowEquipment: () => void; onStartReconstruction: (method: ReconstructionMethodId, options: ReconstructionOptions) => void; cardGateReason?: string | null; onOpenProject: () => void; openProjectReason: string | null }) {
  const reconstruction = ws.reconstruction;
  const [method, setMethod] = useState<ReconstructionMethodId>("fdk");
  const [changing, setChanging] = useState(false);
  const [pickerIndex, setPickerIndex] = useState<number | null>(null);
  const [pickerOrigin, setPickerOrigin] = useState<CSSProperties>();
  const [pluginFolderError, setPluginFolderError] = useState<string | null>(null);
  const restorePickerFocus = useRef(false);
  const pickerId = useId();
  const workspace = useRef<HTMLDivElement>(null);
  const methodButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; top: number; moved: boolean } | null>(null);
  const pickerOpen = pickerIndex !== null;
  const activeIndex = Math.min(pickerIndex ?? 0, reconstruction.methods.length - 1);
  const activeMethod = reconstruction.methods[activeIndex];
  const desktop = isDesktopRuntime();

  const openPicker = (event: MouseEvent<HTMLButtonElement>) => {
    const panel = workspace.current!.getBoundingClientRect();
    const bar = event.currentTarget;
    const origin = bar.getBoundingClientRect();
    // The canvas may be scaled to fit the desktop window.
    const scale = panel.width / workspace.current!.offsetWidth;
    setPickerOrigin({
      "--picker-top": `${(origin.top - panel.top) / scale}px`,
      "--picker-right": `${(panel.right - origin.right) / scale}px`,
      "--picker-bottom": `${(panel.bottom - origin.bottom) / scale}px`,
      "--picker-left": `${(origin.left - panel.left) / scale}px`,
    } as CSSProperties);
    setPickerIndex(Math.max(0, reconstruction.methods.findIndex(entry => entry.id === method)));
  };
  const closePicker = () => {
    restorePickerFocus.current = true;
    setPickerIndex(null);
  };
  const scrollToMethod = (index: number) => {
    const element = list.current;
    const row = element?.querySelector<HTMLElement>('[role="option"]');
    if (!element || !row) return;
    const next = Math.max(0, Math.min(reconstruction.methods.length - 1, index));
    element.scrollTop = next * row.offsetHeight;
    setPickerIndex(next);
  };

  useLayoutEffect(() => {
    if (!pickerOpen) {
      if (restorePickerFocus.current) methodButton.current?.focus({ preventScroll: true });
      restorePickerFocus.current = false;
      return;
    }
    const element = list.current;
    const row = element?.querySelector<HTMLElement>('[role="option"]');
    if (!element) return;
    if (row) element.scrollTop = activeIndex * row.offsetHeight;
    element.focus({ preventScroll: true });
    // Subsequent navigation owns scroll position until the picker closes.
  }, [pickerOpen]);
  useEffect(() => {
    const element = list.current;
    if (!pickerOpen || !element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const row = element.querySelector<HTMLElement>('[role="option"]');
      if (!row || !event.deltaY) return;
      element.scrollTop = (Math.round(element.scrollTop / row.offsetHeight) + Math.sign(event.deltaY)) * row.offsetHeight;
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [pickerOpen]);
  const [details, setDetails] = useState<"project" | "reconstruction" | null>(null);
  const [mode, setMode] = useState<ReconstructionOptions["mode"]>("monochrome");
  const [calibration, setCalibration] = useState<string | null>(null);
  const [calibrationError, setCalibrationError] = useState<string | null>(null);
  const [pickingCalibration, setPickingCalibration] = useState(false);
  const calibrationContext=useRef(0);
  useEffect(() => {calibrationContext.current+=1;return () => {calibrationContext.current+=1;};}, [ws.scanSetup.taskId,ws.scanSetup.savePath]);
  useEffect(() => {setCalibration(null);setCalibrationError(null);setPickingCalibration(false);setMode("monochrome");}, [ws.scanSetup.taskId, ws.scanSetup.savePath]);
  const selectCalibration=() => {
    if (calibration) {setCalibration(null);return;}
    const context=calibrationContext.current;setPickingCalibration(true);setCalibrationError(null);
    void chooseMaterialCalibration().then(value => {if(context===calibrationContext.current)setCalibration(value);})
      .catch(error => {if(context===calibrationContext.current)setCalibrationError(String(error));})
      .finally(() => {if(context===calibrationContext.current)setPickingCalibration(false);});
  };
  useEffect(() => { if (reconstruction.selectedMethod) setMethod(reconstruction.selectedMethod); if (reconstruction.status !== "completed") setChanging(false); }, [reconstruction.selectedMethod, reconstruction.status]);
  const loadingProject = openingProject || Boolean(projectOperation && ["queued", "running", "cancelling"].includes(projectOperation.status));
  const projectFailed = !loadingProject && Boolean(projectOperation && ["failed", "rejected", "cleanup_unconfirmed"].includes(projectOperation.status));
  const projectCancelled = !loadingProject && projectOperation?.status === "cancelled";
  const noDataset = ws.scanSetup.projectionCount === 0;
  const running = reconstruction.status === "running";
  const completed = reconstruction.status === "completed";
  const failed = reconstruction.status === "failed";
  // A camera-card task whose data is not imported and verified is refused here
  // with its explicit reason, independent of the engine's unlocked flag.
  const cardBlocked = Boolean(cardGateReason) && !loadingProject;
  const canEdit = reconstruction.unlocked && !loadingProject && !running && !busy && !stale && !pickingCalibration && !cardGateReason;
  const canChoose = canEdit && (!completed || changing);
  const canStart = canChoose && method === "fdk" && reconstruction.methods.some(entry => entry.id === method && entry.enabled);
  const volumeControls = !loadingProject && completed && centerView === "reconstruction" && volumeReady && volume3DAvailable;
  const percent = completed ? 100 : Math.max(0, Math.min(100, reconstruction.percent));
  const projectProgress = projectOperation?.progress;
  const loadDeterminate = Boolean(projectProgress && projectProgress.totalBytes > 0);
  const loadPercent = Math.max(0, Math.min(99, projectProgress?.percent || 0));
  const loadTime = stale ? "Waiting for the control service…"
    : projectOperation?.status === "cancelling" ? "Waiting for cancellation…"
    : formatProjectRemainingTime(projectProgress?.estimatedRemainingSec);
  const loadMessage = stale ? "Control service unavailable; project loading is unconfirmed."
    : projectOperation?.status === "cancelling" ? "Cancelling project validation…"
    : "Verifying project files…";
  const title = loadingProject ? "Opening scan project…" : projectFailed ? "Scan project could not be opened" : projectCancelled ? "Project opening cancelled"
    : cardBlocked ? "Verified card import required"
    : failed ? "Reconstruction failed" : running ? `Reconstructing · ${percent}%` : completed ? "Result cached" : reconstruction.unlocked ? "Ready to reconstruct" : noDataset ? "No scan project loaded" : "Awaiting sealed scan";
  const selectedMethod = reconstruction.methods.find(entry => entry.id === method);
  const selectedReason = selectedMethod?.reason;
  const startReason = cardGateReason || (loadingProject ? "Validating project…" : stale ? "Control service unavailable" : busy ? "Task or device operation occupied" : running ? `Reconstructing · ${percent}%` : completed && !changing ? "Change method to reconstruct again" : pickingCalibration ? "Selecting…" : !reconstruction.unlocked ? reconstruction.message : selectedReason || (!canStart ? reconstruction.message : null));
  const methodLabel = localize(englishDisplayText(selectedMethod?.label || "–"));
  const colourDisabledReason = !canChoose ? localize(englishDisplayText(startReason || "Unavailable")) : undefined;
  const pluginFolderLabel = localize("Open reconstruction plugin folder");
  const pluginFolderHint = desktop ? pluginFolderLabel : localize("The reconstruction plugin folder requires the desktop application");
  const methodDisabled = (entry: (typeof reconstruction.methods)[number]) => !canEdit || !entry.enabled || entry.id !== "fdk";
  const confirmMethod = (entry: (typeof reconstruction.methods)[number]) => {
    if (methodDisabled(entry)) return;
    setMethod(entry.id);
    if (completed) setChanging(true);
    closePicker();
  };
  return <div className="recon-workspace" ref={workspace} data-picker-open={pickerOpen} aria-busy={loadingProject} onBlur={event => {
    if (pickerOpen && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setPickerIndex(null);
  }} onKeyDown={event => {
    if (pickerOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePicker();
    }
  }}>
    <section className="recon-workspace__card recon-workspace__facts" inert={pickerOpen}>
      <strong className={projectFailed || failed || cardBlocked ? "tone-danger" : ""} role="status">{localize(title)}</strong>
      {noDataset && !loadingProject && <p className="recon-workspace__intro">{localize("Open a completed scan project first, then choose a method and view")}</p>}
      {cardBlocked && <p className="recon-workspace__gate" role="status">{localize(cardGateReason)}</p>}
      <dl className="recon-workspace__fact-list">
        <dt>{localize("Dataset")}</dt><dd className={noDataset ? "is-muted" : ""} title={loadingProject || noDataset ? undefined : `${ws.scanSetup.savePath}/${ws.scanSetup.taskId}`}>{localize(loadingProject ? "Validating saved files…" : noDataset ? "Not loaded" : `${ws.progress.captured} / ${ws.scanSetup.projectionCount} projections`)}</dd>
        <dt>{localize("References")}</dt><dd className={noDataset ? "is-muted" : ""}>{localize(loadingProject ? "Validation pending" : noDataset ? "–" : `Dark ${ws.scanFlow.references.preDark} · Flat ${ws.scanFlow.references.preFlat}`)}</dd>
        <dt>{localize("Compute")}</dt><dd>{localize(method === "sirt" ? "SIRT · CPU" : "Auto CPU / GPU")}</dd>
      </dl>
      {loadingProject ? <div className="recon-workspace__progress recon-workspace__load-progress">
        <div className="recon-workspace__load-summary"><span>{localize(loadMessage)}</span><b>{localize(loadDeterminate ? `${loadPercent}%` : "–")}</b></div>
        <div className={`recon-workspace__progress-track${loadDeterminate ? "" : " is-indeterminate"}`} role="progressbar" aria-label={localize("Scan project loading progress")} aria-valuenow={loadDeterminate ? loadPercent : undefined} aria-valuemin={0} aria-valuemax={100} aria-valuetext={localize(loadDeterminate ? `${loadPercent}% of file data checked` : "Preparing project validation")}><i style={{ width: loadDeterminate ? `${loadPercent}%` : undefined }} /></div>
        <div className="recon-workspace__load-summary"><span>{localize(loadDeterminate ? `${projectProgress!.verifiedFiles} / ${projectProgress!.totalFiles} files verified` : "Reading project metadata…")}</span><b role="status">{localize(loadTime)}</b></div>
      </div>
        : projectFailed ? <div className="recon-workspace__progress"><span>{localize(noDataset ? "No dataset loaded" : "Previous dataset unchanged")}</span><button onClick={() => setDetails("project")}>{localize("Project error details…")}</button></div>
        : cardBlocked ? <div className="recon-workspace__progress"><span>{localize(cardGateReason)}</span></div>
        : noDataset ? null
        : <div className="recon-workspace__progress" role="progressbar" aria-label={localize("Reconstruction progress")} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}><span className="recon-workspace__progress-track"><i style={{ width: `${percent}%` }} /></span><b>{localize(percent)}%</b></div>}
      <div className="recon-workspace__action">
        {noDataset ? <>
          <button className="recon-workspace__open-project" disabled={loadingProject || Boolean(openProjectReason)} onClick={onOpenProject}>{localize(loadingProject ? "Validating project…" : "Open Scan Project…")}</button>
          {openProjectReason && <p className="recon-workspace__reason">{localize(englishDisplayText(openProjectReason))}</p>}
        </> : <>
          <button className="recon-workspace__primary" disabled={!canStart} onClick={() => {
            setChanging(false);
            onStartReconstruction(method, { mode, ...(mode === "multicolor" && calibration ? { materialCalibrationPath: calibration } : {}) });
          }}>{localize(loadingProject ? "Validating project…" : running ? `Reconstructing · ${percent}%` : completed && !changing ? "Reconstruction complete" : failed ? "Retry reconstruction" : cardBlocked ? "Import and verify card data first" : "Start reconstruction")}</button>
          {!canStart && startReason && <p className="recon-workspace__reason">{localize(englishDisplayText(startReason))}</p>}
          {(failed || changing) && <button className="recon-workspace__text-action" disabled={loadingProject} onClick={() => failed ? setDetails("reconstruction") : setChanging(false)}>{localize(failed ? "Error details…" : "Cancel method change")}</button>}
        </>}
      </div>
    </section>
    <div className="recon-workspace__controls">
    <section className="recon-workspace__card recon-workspace__colour-card" inert={pickerOpen}>
      <h3>{localize("Colour mode")}</h3>
      <div className="recon-workspace__colour-modes" role="group" aria-label={localize("Reconstruction colour mode")}>
        {(["monochrome", "multicolor"] as const).map(value => <button key={value} type="button"
          aria-pressed={mode === value} disabled={!canChoose}
          title={colourDisabledReason || localize(value === "monochrome" ? "Automatic best reference band" : "Automatic stack emission bands")}
          onClick={() => { setMode(value); setMethod("fdk"); }}>
          {localize(value === "monochrome" ? "Monochrome" : "Multicolor")}
        </button>)}
      </div>
      {mode === "multicolor" && <div className="recon-workspace__calibration"><button disabled={!canChoose} title={localize(calibration || "Optional measured two-basis calibration; without it colours show camera responses only")} onClick={selectCalibration}>{localize(pickingCalibration ? "Selecting…" : calibration ? "Clear calibration" : "Material calibration…")}</button><span role="status">{localize(calibrationError ? englishDisplayText(calibrationError) : calibration ? "Engine will validate calibration" : "Colour responses · materials unverified")}</span></div>}
    </section>
    <section className="recon-workspace__method-card" inert={pickerOpen}>
      <div className="recon-workspace__method-controls">
        <button type="button" className="recon-workspace__method-trigger" ref={methodButton}
          aria-haspopup="listbox" aria-expanded={pickerOpen} aria-controls={pickerOpen ? pickerId : undefined}
          onClick={openPicker}>
          <span>{localize("Method")}</span>
          <span className="recon-workspace__method-current">{methodLabel}</span>
        </button>
        <span className="recon-workspace__method-add-slot" title={pluginFolderHint}>
          <button type="button" className="recon-workspace__method-add" disabled={!desktop}
            aria-label={pluginFolderLabel} onClick={() => {
              setPluginFolderError(null);
              void openReconstructionPluginFolder().catch(error => setPluginFolderError(String(error)));
            }}>
            <LineIcon name="plus" />
          </button>
        </span>
      </div>
    </section>
    <section className="recon-workspace__card recon-workspace__view-card" inert={pickerOpen}>
        <div className="recon-workspace__view-controls">
          <button onClick={onShowEquipment} aria-pressed={centerView === "equipment"}>{localize("Equipment")}</button>
          <button disabled={loadingProject || !completed} onClick={onOpenReconstruction} aria-pressed={centerView === "reconstruction"}>{localize("Result")}</button>
          <button disabled={!volumeControls} onClick={() => onVolumeMode("mip")} aria-pressed={volumeControls && volumeMode === "mip"}>{localize("MIP")}</button>
          <button disabled={!volumeControls} onClick={() => onVolumeMode("opacity")} aria-pressed={volumeControls && volumeMode === "opacity"}>{localize("Opacity")}</button>
          <button disabled={!volumeControls} className="recon-workspace__text-action recon-workspace__reset" onClick={onResetVolume}>{localize("Reset view")}</button>
        </div>
    </section>
    </div>
    {pickerOpen && <div className="recon-workspace__picker" style={pickerOrigin} onPointerDown={event => {
      if (event.target === event.currentTarget) event.preventDefault();
    }}>
      <div className="recon-workspace__picker-window" aria-hidden="true" />
      <div className="recon-workspace__picker-list" id={pickerId} ref={list} role="listbox" tabIndex={0}
        aria-label={localize("Reconstruction method")}
        aria-activedescendant={activeMethod ? `${pickerId}-${activeMethod.id}` : undefined}
        onScroll={event => {
          const element = event.currentTarget;
          const row = element.querySelector<HTMLElement>('[role="option"]');
          if (row) setPickerIndex(Math.min(reconstruction.methods.length - 1, Math.round(element.scrollTop / row.offsetHeight)));
        }}
        onKeyDown={event => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            scrollToMethod(activeIndex + (event.key === "ArrowDown" ? 1 : -1));
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (activeMethod) confirmMethod(activeMethod);
          } else if (event.key === "Tab") {
            event.preventDefault();
          }
        }}
        onPointerDown={event => {
          drag.current = null;
          if (event.pointerType !== "mouse" || event.button !== 0 || !(event.target as HTMLElement).closest('[role="option"]')) return;
          event.preventDefault();
          drag.current = { y: event.clientY, top: event.currentTarget.scrollTop, moved: false };
        }}
        onPointerMove={event => {
          const start = drag.current;
          if (!start || !event.buttons) return;
          const element = event.currentTarget;
          const delta = (start.y - event.clientY) * element.offsetHeight / element.getBoundingClientRect().height;
          if (!start.moved && Math.abs(delta) < 4) return;
          if (!start.moved) {
            start.moved = true;
            element.style.scrollSnapType = "none";
            element.setPointerCapture(event.pointerId);
          }
          element.scrollTop = start.top + delta;
        }}
        onLostPointerCapture={event => {
          event.currentTarget.style.removeProperty("scroll-snap-type");
          drag.current = null;
        }}
        onPointerUp={() => { drag.current = null; }}
        onPointerCancel={() => { drag.current = null; }}>
        {reconstruction.methods.map((entry, index) => {
          const disabled = methodDisabled(entry);
          const reason = entry.id !== "fdk" ? "Automatic colour processing currently requires FDK"
            : (!entry.enabled && entry.reason) || startReason;
          const label = localize(englishDisplayText(entry.label));
          return <button key={entry.id} id={`${pickerId}-${entry.id}`} type="button" role="option"
            className="recon-workspace__picker-option" aria-selected={entry.id === method}
            aria-disabled={disabled} tabIndex={-1} data-distance={Math.min(3, Math.abs(activeIndex - index))}
            title={disabled ? localize(englishDisplayText(reason || "Unavailable")) : label}
            onClick={() => confirmMethod(entry)}>
            <span className="recon-workspace__picker-mark" aria-hidden="true" />
            <span>{label}</span>
          </button>;
        })}
      </div>
    </div>}
    {pluginFolderError && <WorkstationDialog title={pluginFolderLabel} onClose={() => setPluginFolderError(null)}>
      <p>{localize("Could not open the reconstruction plugin folder.")}</p>
      <p className="reconstruction-full-error">{pluginFolderError}</p>
    </WorkstationDialog>}
    {details && <WorkstationDialog title={localize(details === "project" ? "Scan Project Error" : "Reconstruction Error")} onClose={() => setDetails(null)}><p className="reconstruction-full-error">{localize(englishDisplayText(details === "project" ? projectOperation?.error || "Scan project validation failed" : reconstruction.message || "Reconstruction failed"))}</p>{details === "project" && <p>{localize("The previous dataset is unchanged. Check the reported files, then use Task → Open Scan Project… to retry.")}</p>}</WorkstationDialog>}
  </div>;
}
