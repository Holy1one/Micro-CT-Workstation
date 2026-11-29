import { localize } from "./i18n";
/** Compact reconstruction controls; events are supplied by the domain console log. */
import { englishDisplayText } from "./engine/native-labels";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, MouseEvent } from "react";
import type { DeviceOperation, ReconstructionMethodId, ReconstructionOptions, WorkstationView } from "./engine/types";
import { chooseMaterialCalibration } from "./platform/desktopPaths";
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
  const [dialIndex, setDialIndex] = useState<number | null>(null);
  const dialId = useId();
  const methodButton = useRef<HTMLButtonElement>(null);
  const dial = useRef<HTMLDivElement>(null);
  const dialOpen = dialIndex !== null;
  const dialCount = Math.max(1, reconstruction.methods.length);
  const activeIndex = (dialIndex ?? 0) % dialCount;
  const openDial = (event: MouseEvent<HTMLButtonElement>) => {
    methodButton.current = event.currentTarget;
    setDialIndex(Math.max(0, reconstruction.methods.findIndex(entry => entry.id === method)));
  };
  const closeDial = () => {
    setDialIndex(null);
    methodButton.current?.focus({ preventScroll: true });
  };
  const moveDial = useCallback((steps: number) => setDialIndex(index =>
    index === null ? null : ((index + steps) % dialCount + dialCount) % dialCount), [dialCount]);

  useEffect(() => {
    if (!dialOpen || !dial.current) return;
    const option = dial.current.querySelectorAll<HTMLButtonElement>('[role="option"]')[activeIndex];
    (option ?? dial.current).focus({ preventScroll: true });
  }, [dialOpen, activeIndex]);
  useEffect(() => {
    const element = dial.current;
    if (!dialOpen || !element) return;
    let delta = 0;
    const threshold = 48;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
      delta += pixels;
      const steps = Math.trunc(delta / threshold);
      if (!steps) return;
      delta -= steps * threshold;
      moveDial(steps);
    };
    element.addEventListener("wheel", onWheel, { passive: false });
    return () => element.removeEventListener("wheel", onWheel);
  }, [dialOpen, moveDial]);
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
  const moreMethods = localize("More methods will appear here when registered by the engine");
  const dialSweep = 120;
  const compactDialStep = 32;
  const dialStep = dialCount > 3 ? dialSweep / (dialCount - 1) : compactDialStep;
  const dialPosition = (index: number): CSSProperties => {
    // Screen angles increase clockwise, so the upper end of the left arc is 240°.
    const offset = ((dialCount - 1) / 2 - index) * dialStep;
    // Tuck labels at the ends toward the console's vertical centre.
    const labelShift = Math.sign(offset) * Math.max(0, Math.abs(offset) - compactDialStep) * 1.5;
    return {
      "--dial-angle": `${180 + offset}deg`,
      "--dial-label-shift": `${labelShift}px`,
    } as CSSProperties;
  };
  return <div className="recon-workspace" aria-busy={loadingProject} onBlur={event => {
    if (dialOpen && event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setDialIndex(null);
  }} onKeyDown={event => {
    if (dialOpen && event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeDial();
    }
  }}>
    <section className="recon-workspace__card recon-workspace__facts" inert={dialOpen}>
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
    <section className="recon-workspace__card recon-workspace__colour-card" inert={dialOpen}>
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
    <section className="recon-workspace__card recon-workspace__method-card">
      <h3>{localize("Method")}</h3>
      <div className="recon-workspace__method-controls">
        <button type="button" className="recon-workspace__method-trigger"
          aria-haspopup="listbox" aria-expanded={dialOpen} aria-controls={dialOpen ? dialId : undefined}
          onClick={openDial}>{methodLabel}</button>
        <span className="recon-workspace__method-add-slot" title={moreMethods}>
          <button type="button" className="recon-workspace__method-add" disabled aria-label={moreMethods}>
            <span aria-hidden="true">+</span>
          </button>
        </span>
      </div>
      {dialOpen && <div className="recon-workspace__dial" ref={dial} tabIndex={-1} onPointerDown={event => {
        if (event.target === event.currentTarget) event.preventDefault();
      }} onClick={event => {
        if (event.target === event.currentTarget) closeDial();
      }} onKeyDown={event => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          moveDial(event.key === "ArrowDown" ? 1 : -1);
        } else if (event.key === "Tab") {
          event.preventDefault();
        }
      }}>
        <svg className="recon-workspace__dial-arc" viewBox="-112 -112 224 224" aria-hidden="true">
          <circle r="112" pathLength="360" strokeDasharray={`${dialSweep} ${360 - dialSweep}`} transform={`rotate(${180 - dialSweep / 2})`} />
        </svg>
        <div role="listbox" id={dialId} aria-label={localize("Reconstruction method")}>
          {reconstruction.methods.map((entry, index) => {
            const disabled = !canEdit || !entry.enabled || entry.id !== "fdk";
            const reason = entry.id !== "fdk" ? "Automatic colour processing currently requires FDK"
              : (!entry.enabled && entry.reason) || startReason;
            const label = localize(englishDisplayText(entry.label));
            return <button key={entry.id} type="button" role="option" className="recon-workspace__dial-option"
              aria-selected={entry.id === method} aria-disabled={disabled} tabIndex={activeIndex === index ? 0 : -1}
              data-distance={Math.min(3, Math.abs(activeIndex - index))}
              title={disabled ? localize(englishDisplayText(reason || "Unavailable")) : label} style={dialPosition(index)}
              onClick={() => {
                if (disabled) return;
                setMethod(entry.id);
                if (completed) setChanging(true);
                closeDial();
              }}><span className="recon-workspace__dial-dot" aria-hidden="true" /><span className="recon-workspace__dial-label">{label}</span></button>;
          })}
        </div>
      </div>}
    </section>
    <section className="recon-workspace__card recon-workspace__view-card" inert={dialOpen}>
        <div className="recon-workspace__view-controls">
          <button onClick={onShowEquipment} aria-pressed={centerView === "equipment"}>{localize("Equipment")}</button>
          <button disabled={loadingProject || !completed} onClick={onOpenReconstruction} aria-pressed={centerView === "reconstruction"}>{localize("Result")}</button>
          <button disabled={!volumeControls} onClick={() => onVolumeMode("mip")} aria-pressed={volumeControls && volumeMode === "mip"}>{localize("MIP")}</button>
          <button disabled={!volumeControls} onClick={() => onVolumeMode("opacity")} aria-pressed={volumeControls && volumeMode === "opacity"}>{localize("Opacity")}</button>
          <button disabled={!volumeControls} className="recon-workspace__text-action recon-workspace__reset" onClick={onResetVolume}>{localize("Reset view")}</button>
        </div>
    </section>
    </div>
    {dialOpen && <div className="recon-workspace__frost" aria-hidden="true"
      onPointerDown={event => event.preventDefault()} onClick={closeDial} />}
    {details && <WorkstationDialog title={localize(details === "project" ? "Scan Project Error" : "Reconstruction Error")} onClose={() => setDetails(null)}><p className="reconstruction-full-error">{localize(englishDisplayText(details === "project" ? projectOperation?.error || "Scan project validation failed" : reconstruction.message || "Reconstruction failed"))}</p>{details === "project" && <p>{localize("The previous dataset is unchanged. Check the reported files, then use Task → Open Scan Project… to retry.")}</p>}</WorkstationDialog>}
  </div>;
}
