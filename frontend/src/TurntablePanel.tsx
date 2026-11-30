import { localize } from "./i18n";
/** Permanent prescribed-direction controls and the single scan-preparation entry.
 *  Same instrument grammar as the camera panel: open device group, titled
 *  move section, mono position readout and a footer with the preflight status. */
import { deviceConnectionLabel, englishDisplayText } from "./engine/native-labels";
import { useState } from "react";
import type { EngineCommand, EngineSnapshot } from "./engine/types";
import { deviceConnectionReason, failureAdvice, manualControlReason, parseEngineCode } from "./engine/deviceControls";
import { LineIcon } from "./icons";
export function TurntablePanel({ snapshot, pending, stale, run, onPreflight, onRecovery, onBench }: { snapshot: EngineSnapshot; pending: boolean; stale: boolean; run: (command: EngineCommand) => Promise<EngineSnapshot>; onPreflight: () => void; onRecovery: () => void; onBench: () => void }) {
  const turntable = snapshot.deviceControls.turntable;
  const ws = snapshot.workstation!;
  const [kind, setKind] = useState<"relative" | "phase">("relative");
  const [angle, setAngle] = useState("3");
  const [error, setError] = useState<string | null>(null);
  const manualReason = manualControlReason(snapshot, stale) || (pending ? "Operation pending" : null);
  const connectionReason = deviceConnectionReason(snapshot, stale) || turntable.reason || (pending ? "Operation pending" : null);
  const homeReason = manualReason || (!turntable.connected ? "Connect the turntable" : !ws.xray.connected && !turntable.benchMode ? "Confirmed OFF or physically isolated bench required" : null);
  const motionReason = manualReason || (!turntable.connected || turntable.status?.state !== "IDLE" || !turntable.status.referenceValid || !turntable.status.homed || !turntable.status.rearmed ? "Confirmed HOME reference and IDLE required" : null);
  const number = Number(angle);
  const invalid = !angle.trim() || !Number.isFinite(number) || number < 0 || (kind === "relative" ? number <= 0 || number > 360 : number >= 360) || Math.abs(number * 1000 - Math.round(number * 1000)) > 1e-6;
  const act = (command: EngineCommand) => { setError(null); void run(command).catch(reason => setError(reason instanceof Error ? reason.message : String(reason))); };
  const errorCode = parseEngineCode(error);
  const connectionAdvice = errorCode === "NANO_NO_SERIAL_DEVICE"
    ? "No USB serial port · Check data cable and driver"
    : errorCode === "NANO_NO_COMPATIBLE_PORT" || errorCode === "NANO_PORT_OPEN_FAILED" || errorCode === "NANO_HANDSHAKE_FAILED"
      ? failureAdvice(errorCode)?.action
      : null;
  const footerReason = connectionReason || error || homeReason || motionReason;
  const footerText = localize((!connectionReason && connectionAdvice) || englishDisplayText(footerReason) || "Motion ready");
  const footerTitle = !connectionReason && connectionAdvice ? `${error}\n${footerText}` : localize(englishDisplayText(footerReason) || undefined);
  // A stale snapshot no longer vouches for the HOME reference: the last confirmed
  // readback is evidence, not a live claim, so the chip must fall back to UNKNOWN.
  const referenceKnown = !stale && Boolean(turntable.status?.referenceValid && turntable.status.homed);
  const position = stale || turntable.confirmedAngleDeg === null ? "– °" : `${turntable.confirmedAngleDeg.toFixed(3)}°`;
  return <section className="panel turntable-panel" id="turntable-panel"><header className="panel__header"><LineIcon name="rotate" size={15} className="panel__icon" /><h2>{localize("Turntable")}</h2><span className={`chip ${stale ? "chip--warn" : "chip--muted"}`} title={localize(`Motion state: ${stale ? "UNKNOWN" : turntable.status?.state || "UNKNOWN"}`)}>{localize(deviceConnectionLabel(turntable.connected, stale))}</span></header><div className="device-body">
    <div className="device-group">
      <div className="device-group__head"><h3 className="device-group__title">{localize("Position")}</h3><span className={`chip ${referenceKnown ? "chip--accent" : "chip--muted"}`} title={localize(referenceKnown ? "HOME reference confirmed" : "Reference unknown / invalid")}>{localize(referenceKnown ? "REFERENCE OK" : "REFERENCE UNKNOWN")}</span></div>
      <div className="device-well device-well--readout"><span className="device-value" title={localize(position === "– °" ? "Position unknown; confirmed readback required" : position)} aria-label={localize(position === "– °" ? "Position unknown" : undefined)}>{localize(position)}</span></div>
      <div className="device-grid device-grid--4"><button disabled={Boolean(connectionReason)} title={localize(englishDisplayText(connectionReason) || undefined)} onClick={() => act({ type: turntable.connected ? "turntable_disconnect" : "turntable_connect" })}>{localize(turntable.connected ? "Disconnect" : "Connect")}</button><button onClick={() => act({ type: "turntable_status" })}>{localize("Status")}</button><button disabled={Boolean(homeReason)} title={localize(englishDisplayText(homeReason) || undefined)} onClick={() => act({ type: "turntable_home" })}>{localize("HOME")}</button><button onClick={onBench} title={localize("Bench mode, warning state and manual turntable checks")}>{localize("Bench…")}</button></div>
    </div>
    <div className="device-section">
      <div className="device-section__head"><h3 className="device-section__title">{localize("Move · prescribed direction only")}</h3></div>
      <div className="device-grid device-grid--pick" style={{ gridTemplateColumns: "minmax(0, 1.4fr) minmax(0, 1fr) 68px" }}><select className="device-control" aria-label={localize("Turntable move kind")} title={localize("Targets require confirmed arrival; reverse motion is not offered")} value={kind} onChange={event => setKind(event.target.value as typeof kind)}><option value="relative">{localize("Forward relative °")}</option><option value="phase">{localize("Forward to phase °")}</option></select><input className="device-control" aria-label={localize("Prescribed direction angle")} value={angle} inputMode="decimal" onChange={event => setAngle(event.target.value)} /><button disabled={Boolean(motionReason) || invalid} title={localize(englishDisplayText(motionReason) || undefined)} onClick={() => act({ type: kind === "relative" ? "turntable_relative" : "turntable_to_angle", angleDeg: number })}>{localize("Rotate")}</button></div>
    </div>
    <div className="device-footer"><p role="status" title={footerTitle}>{footerText}</p><span className={`chip ${ws.preflight.tone === "pass" ? "chip--accent" : "chip--muted"}`}>{localize(ws.preflight.word)}</span></div>
    <div className="permanent-preflight"><button disabled={stale || (!snapshot.deviceControls.taskLock.locked && (pending || ["running", "paused", "finishing", "stopping"].includes(snapshot.phase)))} onClick={snapshot.deviceControls.taskLock.locked ? onRecovery : onPreflight}>{localize(snapshot.deviceControls.taskLock.locked ? "Resume / end retained task…" : "Prepare scan / Preflight…")}</button><div className="preflight" role="progressbar" aria-valuenow={ws.preflight.percent} aria-valuemin={0} aria-valuemax={100}><span className="preflight__fill" style={{ width: `${ws.preflight.percent}%` }} /></div></div>
  </div></section>;
}
