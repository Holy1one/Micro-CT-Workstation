import { localize } from "./i18n";
/** Compact reconstruction controls; events are supplied by the domain console log. */
import { englishDisplayText } from "./engine/native-labels";
import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { CaretDown, PlusIcon, TriangleIcon } from "@phosphor-icons/react";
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
  const [pluginFolderError, setPluginFolderError] = useState<string | null>(null);
  const restorePickerFocus = useRef(false);
  const pickerId = useId();
  const methodButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const drag = useRef<{ y: number; moved: boolean } | null>(null);
  const pickerOpen = pickerIndex !== null;
  const methods = reconstruction.methods;
  const wheelMethods = [...methods, ...methods, ...methods];
  // Keep logical positions stable as the rendered window moves across repeated laps.
  const activeIndex = pickerIndex ?? 0;
  const wrapIndex = (index: number, length: number) => ((index % length) + length) % length;
  const visibleIndices = wheelMethods.length
    ? Array.from({ length: 7 }, (_, slot) => activeIndex + slot - 3)
    : [];
  const confirmedIndex = methods.findIndex(entry => entry.id === method);
  const nearestConfirmedIndex = confirmedIndex < 0 ? null : confirmedIndex + methods.length *
    Math.round((activeIndex - confirmedIndex) / methods.length);
  const desktop = isDesktopRuntime();

  const openPicker = () => {
    drag.current = null;
    setPickerIndex(methods.length + Math.max(0, confirmedIndex));
  };
  const closePicker = () => {
    restorePickerFocus.current = true;
    setPickerIndex(null);
  };
  const stepPicker = (steps: number) => setPickerIndex(index => index === null ? null : index + steps);

  useLayoutEffect(() => {
    if (!pickerOpen) {
      if (restorePickerFocus.current) methodButton.current?.focus({ preventScroll: true });
      restorePickerFocus.current = false;
      return;
    }
    list.current?.focus({ preventScroll: true });
  }, [pickerOpen]);
  useEffect(() => {
    const element = list.current;
    if (!pickerOpen || !element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.deltaY) stepPicker(Math.sign(event.deltaY));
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
  const percent = completed ? 100 : Math.max(0, Math.min(99, reconstruction.percent));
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
    : failed ? "Reconstruction failed" : running ? `Reconstructing · ${percent}%` : completed ? (reconstruction.cachePath ? "Result cached" : "Preview simulation complete") : reconstruction.unlocked ? "Ready to reconstruct" : noDataset ? "No scan project loaded" : "Awaiting sealed scan";
  const selectedMethod = reconstruction.methods.find(entry => entry.id === method);
  const selectedReason = selectedMethod?.reason;
  const startReason = cardGateReason || (loadingProject ? "Validating project…" : stale ? "Control service unavailable" : busy ? "Task or device operation occupied" : running ? `Reconstructing · ${percent}%` : completed && !changing ? "Change method to reconstruct again" : pickingCalibration ? "Selecting…" : !reconstruction.unlocked ? reconstruction.message : selectedReason || (!canStart ? reconstruction.message : null));
  const methodLabel = localize(englishDisplayText(selectedMethod?.label || "–"));
  const colourDisabledReason = !canChoose ? localize(englishDisplayText(startReason || "Unavailable")) : undefined;
  const pluginFolderLabel = localize("Open reconstruction plugin folder");
  const pluginFolderHint = desktop ? pluginFolderLabel : localize("The reconstruction plugin folder requires the desktop application");
  const methodDisabled = (entry: (typeof reconstruction.methods)[number]) => !canEdit || !entry.enabled || entry.id !== "fdk";
  const confirmMethod = (entry: (typeof reconstruction.methods)[number]) => {
    if (!methodDisabled(entry)) {
      setMethod(entry.id);
      if (completed) setChanging(true);
    }
    closePicker();
  };
  const resultVisible = centerView === "reconstruction";
  const pluginFolderButton = <span className="recon-workspace__method-add-slot" title={pluginFolderHint}>
    <button type="button" className="recon-workspace__method-add" disabled={!desktop}
      aria-label={pluginFolderLabel} onClick={() => {
        setPluginFolderError(null);
        void openReconstructionPluginFolder().catch(error => setPluginFolderError(String(error)));
      }}>
      <PlusIcon weight="bold" aria-hidden="true" />
    </button>
  </span>;
  const pluginError = pluginFolderError && <p className="recon-workspace__reason tone-danger" role="alert">
    {localize("Could not open the reconstruction plugin folder.")} {pluginFolderError}
  </p>;
  return <div className="recon-workspace" data-picker-open={pickerOpen} aria-busy={loadingProject} onBlur={event => {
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
          }}>{localize(loadingProject ? "Validating project…" : running ? `Reconstructing · ${percent}%` : completed && !changing ? (reconstruction.cachePath ? "Reconstruction complete" : "Preview simulation complete") : failed ? "Retry reconstruction" : cardBlocked ? "Import and verify card data first" : "Start reconstruction")}</button>
          {!canStart && startReason && <p className="recon-workspace__reason">{localize(englishDisplayText(startReason))}</p>}
          {(failed || changing) && <button className="recon-workspace__text-action" disabled={loadingProject} onClick={() => failed ? setDetails("reconstruction") : setChanging(false)}>{localize(failed ? "Error details…" : "Cancel method change")}</button>}
        </>}
      </div>
    </section>
    <div className="recon-workspace__controls" inert={pickerOpen}>
      <section className="recon-workspace__card recon-workspace__view-card">
        <div className="recon-workspace__view-controls">
          <ViewSwitch label={localize("Reconstruction result view")} checked={resultVisible}
            disabled={!resultVisible && (loadingProject || !completed)}
            onClick={resultVisible ? onShowEquipment : onOpenReconstruction} />
          <ViewSwitch label={localize("Multicolor mode")} checked={mode === "multicolor"}
            disabled={!canChoose} title={colourDisabledReason || localize(mode === "monochrome" ? "Automatic stack emission bands" : "Automatic best reference band")}
            onClick={() => { setMode(mode === "multicolor" ? "monochrome" : "multicolor"); setMethod("fdk"); }} />
          <ViewSwitch label={localize("MIP")} checked={volumeControls && volumeMode === "mip"}
            disabled={!volumeControls} onClick={() => onVolumeMode(volumeMode === "mip" ? "opacity" : "mip")} />
          <button disabled={!volumeControls} className="recon-workspace__reset" onClick={onResetVolume}>{localize("Reset view")}</button>
        </div>
        {mode === "multicolor" && <div className="recon-workspace__calibration"><button disabled={!canChoose} title={localize(calibration || "Optional measured two-basis calibration; without it colours show camera responses only")} onClick={selectCalibration}>{localize(pickingCalibration ? "Selecting…" : calibration ? "Clear calibration" : "Material calibration…")}</button><span role="status">{localize(calibrationError ? englishDisplayText(calibrationError) : calibration ? "Engine will validate calibration" : "Colour responses · materials unverified")}</span></div>}
      </section>
      <section className="recon-workspace__card recon-workspace__method-card">
        <h3>{localize("Method")}</h3>
        <div className="recon-workspace__method-controls">
          <button type="button" className="recon-workspace__method-trigger" ref={methodButton}
            aria-label={localize("Reconstruction method") + ": " + methodLabel}
            aria-haspopup="listbox" aria-expanded={pickerOpen} aria-controls={pickerOpen ? pickerId : undefined}
            onClick={openPicker}>
            <span className="recon-workspace__method-current">{methodLabel}</span>
            <CaretDown aria-hidden="true" />
          </button>
          {pluginFolderButton}
        </div>
        {pluginError}
      </section>
    </div>
    {pickerOpen && <>
      <div className="recon-workspace__picker-scrim" aria-hidden="true" onPointerDown={event => event.preventDefault()} />
      <div className="recon-workspace__picker">
        <section className="recon-workspace__card recon-workspace__picker-card" onKeyDown={event => {
          if (event.key !== "Tab") return;
          event.preventDefault();
          const add = event.currentTarget.querySelector<HTMLButtonElement>("button.recon-workspace__method-add:not(:disabled)");
          if (event.target === list.current && add) add.focus();
          else list.current?.focus();
        }}>
          <h3>{localize("Method")}</h3>
          <div className="recon-workspace__picker-controls">
            <div className="recon-workspace__picker-wheel">
              <div className="recon-workspace__picker-window" aria-hidden="true">
                <TriangleIcon className="recon-workspace__picker-pointer" weight="fill" />
              </div>
              <div className="recon-workspace__picker-list" id={pickerId} ref={list} role="listbox" tabIndex={0}
                aria-label={localize("Reconstruction method")}
                aria-activedescendant={wheelMethods.length ? `${pickerId}-${activeIndex}` : undefined}
                onKeyDown={event => {
                  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                    event.preventDefault();
                    stepPicker(event.key === "ArrowDown" ? 1 : -1);
                  } else if ((event.key === "Enter" || event.key === " ") && wheelMethods.length) {
                    event.preventDefault();
                    const entry = wheelMethods[wrapIndex(activeIndex, wheelMethods.length)];
                    if (!methodDisabled(entry)) confirmMethod(entry);
                  }
                }}
                onPointerDown={event => {
                  drag.current = null;
                  if (!event.isPrimary || event.button !== 0) return;
                  event.preventDefault();
                  drag.current = { y: event.clientY, moved: false };
                }}
                onPointerMove={event => {
                  const start = drag.current;
                  if (!start || !(event.buttons & 1) || !wheelMethods.length) return;
                  const element = event.currentTarget;
                  const step = Number.parseFloat(getComputedStyle(element).getPropertyValue("--reconPickerDragStep"));
                  const scale = element.getBoundingClientRect().height / element.offsetHeight;
                  const steps = Math.trunc((start.y - event.clientY) / (step * scale));
                  if (!steps) return;
                  if (!start.moved) {
                    start.moved = true;
                    element.setPointerCapture(event.pointerId);
                  }
                  start.y -= steps * step * scale;
                  stepPicker(steps);
                }}
                onPointerCancel={() => { drag.current = null; }}>
                {visibleIndices.map(index => {
                  const entry = wheelMethods[wrapIndex(index, wheelMethods.length)];
                  const offset = index - activeIndex;
                  const hidden = Math.abs(offset) > 2;
                  const disabled = methodDisabled(entry);
                  const reason = entry.id !== "fdk" ? "Automatic colour processing currently requires FDK"
                    : (!entry.enabled && entry.reason) || startReason;
                  const label = localize(englishDisplayText(entry.label));
                  return <button key={index} id={`${pickerId}-${index}`} type="button" role="option"
                    className="recon-workspace__picker-option" aria-selected={index === nearestConfirmedIndex}
                    aria-disabled={disabled} aria-hidden={hidden || undefined} tabIndex={-1} data-offset={offset}
                    style={{ "--pickerOffset": offset } as CSSProperties}
                    title={disabled ? localize(englishDisplayText(reason || "Unavailable")) : label}
                    onClick={event => {
                      if (event.button === 0 && !hidden && !drag.current?.moved) confirmMethod(entry);
                    }}>
                    <span className="recon-workspace__picker-label">{label}</span>
                  </button>;
                })}
              </div>
            </div>
            {pluginFolderButton}
          </div>
          {pluginError}
        </section>
      </div>
    </>}
    {details && <WorkstationDialog title={localize(details === "project" ? "Scan Project Error" : "Reconstruction Error")} onClose={() => setDetails(null)}><p className="reconstruction-full-error">{localize(englishDisplayText(details === "project" ? projectOperation?.error || "Scan project validation failed" : reconstruction.message || "Reconstruction failed"))}</p>{details === "project" && <p>{localize("The previous dataset is unchanged. Check the reported files, then use Task → Open Scan Project… to retry.")}</p>}</WorkstationDialog>}
  </div>;
}

function ViewSwitch({ label, checked, disabled, title, onClick }: {
  label: string;
  checked: boolean;
  disabled: boolean;
  title?: string;
  onClick: () => void;
}) {
  return <button type="button" className="recon-workspace__switch" role="switch" aria-checked={checked}
    disabled={disabled} title={title} onClick={onClick}>
    <span>{label}</span>
    <span className="switch-track" aria-hidden="true" />
  </button>;
}
