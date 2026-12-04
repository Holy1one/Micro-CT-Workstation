//! RTS9060 Nano turntable driver for the current PC-direct topology.
//!
//! This module owns the versioned line protocol, serial worker, identity
//! validation, motion acknowledgements, and emergency-stop behavior. Protocol
//! command names are external device contracts and must not be changed without
//! a matching active firmware implementation and parity tests.

use super::planner::{self, MotionPlan};
use serde::Serialize;
use serialport::{SerialPort, SerialPortInfo, SerialPortType};
use std::collections::{HashMap,VecDeque};
use std::fmt;
use std::io::{self, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

pub const BAUD_RATE: u32 = 115_200;
pub const EXPECTED_DEVICE: &str = "RTS9060_NANO";
pub const EXPECTED_PROTOCOL: u32 = 2;
const REQUIRED_CAPABILITIES: [&str; 2] = ["HEARTBEAT_ACK", "XRAY_WARNING"];
const HEARTBEAT_INTERVAL: Duration = Duration::from_millis(500);
const HEARTBEAT_TIMEOUT: Duration = Duration::from_millis(1_500);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const HOME_TIMEOUT: Duration = Duration::from_secs(300);
const MOVE_TIMEOUT: Duration = Duration::from_secs(300);
const STOP_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_LINE_BYTES: usize = 512;
const CH340_IDS: [(u16, u16); 4] = [
    (0x1A86, 0x7523),
    (0x1A86, 0x5523),
    (0x1A86, 0x55D4),
    (0x4348, 0x5523),
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NanoIdentity {
    pub device: String,
    pub version: String,
    pub protocol: u32,
    pub build: String,
    pub buzzer_installed: bool,
    pub capabilities: Vec<String>,
}

/// Advertised by firmware 2.2.0+: every ordinary MOVE waits the unified
/// `MOVE_SETTLE_MS` (150 ms) measured from the last STEP falling edge before
/// `READY_TO_CAPTURE`. A controller without it is still usable (its wait is only
/// longer), but a card scan must not claim the 150 ms contract for it.
pub const MOVE_SETTLE_CAPABILITY: &str = "MOVE_SETTLE_150MS";

impl NanoIdentity {
    /// True when the connected controller advertises the unified 150 ms
    /// last-step-falling-edge settle contract.
    pub fn advertises_move_settle_150ms(&self) -> bool {
        self.capabilities
            .iter()
            .any(|capability| capability == MOVE_SETTLE_CAPABILITY)
    }
    fn require_supported(&self) -> Result<(), NanoError> {
        if self.device != EXPECTED_DEVICE {
            return Err(NanoError::Identity(format!(
                "unexpected device {}; expected {EXPECTED_DEVICE}",
                self.device
            )));
        }
        if self.protocol != EXPECTED_PROTOCOL {
            return Err(NanoError::Identity(format!(
                "unsupported protocol {}; expected {EXPECTED_PROTOCOL}",
                self.protocol
            )));
        }
        if !self.buzzer_installed {
            return Err(NanoError::Identity(
                "required warning buzzer is not installed".into(),
            ));
        }
        for capability in REQUIRED_CAPABILITIES {
            if !self.capabilities.iter().any(|value| value == capability) {
                return Err(NanoError::Identity(format!(
                    "missing required capability {capability}"
                )));
            }
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NanoStatus {
    pub state: String,
    pub position_pulses: i64,
    pub target_pulses: i64,
    pub microsteps: u32,
    pub pulses_per_rev: u32,
    pub reference_valid: bool,
    pub homed: bool,
    pub rearmed: bool,
    pub hall_active: bool,
    pub capture_id: u32,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveTicket {
    pub command_id: u32,
    pub angle_mdeg: i32,
    pub position_pulses: i64,
}

/// One accepted ordinary move together with the single `CAPTURE_HOLD` STATUS the
/// serial owner already read and qualified against that same ticket. Returning
/// that position/CAPTURE_HOLD evidence upward removes the duplicate STATUS reads
/// between `READY_TO_CAPTURE` and the exposure; it is valid only for the session
/// and state generation that produced it, and a later wait (for example the
/// continuous-output cooldown) still has to reread. It is never a new
/// measurement and never a substitute for the matched READY line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MoveOutcome {
    pub ticket: MoveTicket,
    pub ready_status: NanoStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NanoConnectionState {
    Disconnected,
    Discovering,
    Connected,
    Lost,
    Fault,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NanoHealth {
    pub state: NanoConnectionState,
    pub port: Option<String>,
    pub identity: Option<NanoIdentity>,
    pub status: Option<NanoStatus>,
    pub last_heartbeat_rtt_ms: Option<u64>,
    pub last_error: Option<String>,
}

impl Default for NanoHealth {
    fn default() -> Self {
        Self {
            state: NanoConnectionState::Disconnected,
            port: None,
            identity: None,
            status: None,
            last_heartbeat_rtt_ms: None,
            last_error: None,
        }
    }
}

#[derive(Debug)]
pub enum NanoError {
    NotConnected,
    Busy,
    NoSerialDevice,
    NoCompatiblePort(Vec<String>),
    PortOpenFailed(Vec<String>),
    HandshakeFailed(Vec<String>),
    Ambiguous(Vec<String>),
    Transport(String),
    Timeout(String),
    Protocol(String),
    Identity(String),
    Safety(String),
}

impl fmt::Display for NanoError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotConnected => write!(formatter, "Nano is not connected"),
            Self::Busy => write!(formatter, "Nano adapter already has an active session"),
            Self::NoSerialDevice => write!(
                formatter,
                "NANO_NO_SERIAL_DEVICE: No USB serial port (such as CH340) detected. Check the USB data cable, USB port, and driver."
            ),
            Self::NoCompatiblePort(ports) => write!(
                formatter,
                "NANO_NO_COMPATIBLE_PORT: No enumerated port matches the RTS9060 Nano VID:PID allowlist. Observed ports: {}",
                ports.join(", ")
            ),
            Self::PortOpenFailed(errors) => write!(formatter, "NANO_PORT_OPEN_FAILED: {}", errors.join("; ")),
            Self::HandshakeFailed(errors) => write!(formatter, "NANO_HANDSHAKE_FAILED: {}", errors.join("; ")),
            Self::Ambiguous(ports) => write!(
                formatter,
                "multiple compatible RTS9060 Nano devices were found: {}",
                ports.join(", ")
            ),
            Self::Transport(message) => write!(formatter, "transport error: {message}"),
            Self::Timeout(message) => write!(formatter, "timeout: {message}"),
            Self::Protocol(message) => write!(formatter, "protocol error: {message}"),
            Self::Identity(message) => write!(formatter, "identity error: {message}"),
            Self::Safety(message) => write!(formatter, "safety error: {message}"),
        }
    }
}

impl std::error::Error for NanoError {}

pub trait LineTransport: Send {
    fn write_line(&mut self, line: &str) -> io::Result<()>;
    fn read_line(&mut self, timeout: Duration) -> io::Result<Option<String>>;
}

struct SerialLineTransport {
    port: Box<dyn SerialPort>,
    receive_buffer: Vec<u8>,
}

impl SerialLineTransport {
    fn open(port_name: &str) -> Result<Self, serialport::Error> {
        let port = serialport::new(port_name, BAUD_RATE)
            .timeout(Duration::from_millis(50))
            .open()?;
        Ok(Self {
            port,
            receive_buffer: Vec::with_capacity(128),
        })
    }
}

impl LineTransport for SerialLineTransport {
    fn write_line(&mut self, line: &str) -> io::Result<()> {
        self.port.write_all(line.as_bytes())?;
        self.port.write_all(b"\n")?;
        self.port.flush()
    }

    fn read_line(&mut self, timeout: Duration) -> io::Result<Option<String>> {
        let deadline = Instant::now() + timeout;
        loop {
            if let Some(line) = take_buffered_line(&mut self.receive_buffer)? {
                return Ok(Some(line));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Ok(None);
            }
            self.port
                .set_timeout(remaining.min(Duration::from_millis(50)))
                .map_err(|error| io::Error::new(io::ErrorKind::Other, error.to_string()))?;
            let mut buffer = [0_u8; 64];
            match self.port.read(&mut buffer) {
                Ok(count) if count > 0 => self.receive_buffer.extend_from_slice(&buffer[..count]),
                Ok(_) => {}
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                    ) => {}
                Err(error) => return Err(error),
            }
        }
    }
}

fn take_buffered_line(receive_buffer: &mut Vec<u8>) -> io::Result<Option<String>> {
    let newline = receive_buffer.iter().position(|byte| *byte == b'\n');
    // Bound the first frame, not the whole read buffer: one read may contain
    // several valid lines, or the newline of an oversized fragmented line.
    if newline.unwrap_or(receive_buffer.len()) > MAX_LINE_BYTES {
        receive_buffer.clear();
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "serial line exceeded 512 bytes",
        ));
    }
    if let Some(position) = newline {
        let mut line = receive_buffer.drain(..=position).collect::<Vec<_>>();
        while matches!(line.last(), Some(b'\n' | b'\r')) {
            line.pop();
        }
        return String::from_utf8(line)
            .map(Some)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error));
    }
    Ok(None)
}

struct Session {
    epoch: Arc<AtomicU64>,
    sender: mpsc::Sender<WorkerCommand>,
    emergency_sender: mpsc::Sender<mpsc::Sender<Result<(), NanoError>>>,
    worker: Option<JoinHandle<()>>,
    health: Arc<Mutex<NanoHealth>>,
    closed: Arc<AtomicBool>,
}

impl Session {
    fn call<T>(
        &self,
        make_command: impl FnOnce(mpsc::Sender<Result<T, NanoError>>) -> WorkerCommand,
        timeout: Duration,
    ) -> Result<T, NanoError> {
        self.call_cancelled(make_command,timeout,Arc::new(AtomicBool::new(false)))
    }

    fn call_cancelled<T>(&self,make_command:impl FnOnce(mpsc::Sender<Result<T,NanoError>>)->WorkerCommand,timeout:Duration,cancel:Arc<AtomicBool>)->Result<T,NanoError> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(NanoError::NotConnected);
        }
        let (sender, receiver) = mpsc::channel();
        self.sender
            .send(WorkerCommand::Guarded(Box::new(make_command(sender)),self.epoch.load(Ordering::SeqCst),cancel))
            .map_err(|_| NanoError::NotConnected)?;
        receiver
            .recv_timeout(timeout)
            .map_err(|_| NanoError::Timeout("adapter worker did not answer".into()))?
    }

    fn stop_best_effort(&self) {
        let _ = self.stop_emergency();
    }

    fn stop_emergency(&self) -> Result<(), NanoError> {
        NanoAdapter::confirm_stop(self.request_stop()?)
    }

    fn request_stop(&self) -> Result<mpsc::Receiver<Result<(), NanoError>>, NanoError> {
        self.epoch.fetch_add(1,Ordering::SeqCst);
        let (sender, receiver) = mpsc::channel();
        self.emergency_sender
            .send(sender)
            .map_err(|_| NanoError::NotConnected)?;
        Ok(receiver)
    }
}

pub struct NanoAdapter {
    session: Option<Session>,
    health: Arc<Mutex<NanoHealth>>,
}

impl Default for NanoAdapter {
    fn default() -> Self {
        Self::new()
    }
}

impl NanoAdapter {
    pub fn new() -> Self {
        let health = Arc::new(Mutex::new(NanoHealth::default()));
        Self {
            session: None,
            health,
        }
    }

    pub fn health(&self) -> NanoHealth {
        self.health
            .lock()
            .expect("Nano health mutex poisoned")
            .clone()
    }

    pub fn discover_and_connect(&mut self) -> Result<NanoIdentity, NanoError> {
        self.connect_ports(serialport::available_ports, |name| {
            SerialLineTransport::open(name).map(|transport| Box::new(transport) as Box<dyn LineTransport>)
        })
    }

    fn connect_ports(
        &mut self,
        enumerate: impl FnOnce() -> serialport::Result<Vec<SerialPortInfo>>,
        mut open: impl FnMut(&str) -> serialport::Result<Box<dyn LineTransport>>,
    ) -> Result<NanoIdentity, NanoError> {
        if self.session.is_some() {
            return Err(NanoError::Busy);
        }
        set_health(&self.health, |health| {
            health.state = NanoConnectionState::Discovering;
            health.last_error = None;
        });
        let mut ports = enumerate()
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        ports.sort_by(|left, right| left.port_name.cmp(&right.port_name));
        let mut matches = Vec::new();
        let mut rejected = Vec::new();
        let mut opened = false;
        for port in ports.iter().filter(|port| is_ch340(port)) {
            let transport = match open(&port.port_name) {
                Ok(transport) => transport,
                Err(error) => {
                    rejected.push(format!("{}: open failed: {error}", port.port_name));
                    continue;
                }
            };
            opened = true;
            match Self::probe_transport(port.port_name.clone(), transport) {
                Ok(candidate) => matches.push(candidate),
                Err(error) => rejected.push(format!("{}: {error}", port.port_name)),
            }
        }
        match matches.len() {
            0 => {
                let error = if ports.is_empty() {
                    NanoError::NoSerialDevice
                } else if rejected.is_empty() {
                    NanoError::NoCompatiblePort(
                        ports.iter().map(|port| match &port.port_type {
                            SerialPortType::UsbPort(usb) => {
                                format!("{} ({:04X}:{:04X})", port.port_name, usb.vid, usb.pid)
                            }
                            _ => format!("{} (VID:PID unavailable)", port.port_name),
                        }).collect()
                    )
                } else if opened {
                    NanoError::HandshakeFailed(rejected)
                } else {
                    NanoError::PortOpenFailed(rejected)
                };
                set_health(&self.health, |health| {
                    health.state = NanoConnectionState::Disconnected;
                    health.last_error = Some(error.to_string());
                });
                Err(error)
            }
            1 => {
                let (port, identity, transport) = matches.pop().expect("one match");
                self.start_session(port, identity.clone(), transport)?;
                Ok(identity)
            }
            _ => {
                let names = matches
                    .into_iter()
                    .map(|(port, _, _)| port)
                    .collect::<Vec<_>>();
                set_health(&self.health, |health| {
                    health.state = NanoConnectionState::Fault;
                    health.last_error = Some(format!("ambiguous devices: {}", names.join(", ")));
                });
                Err(NanoError::Ambiguous(names))
            }
        }
    }

    pub fn connect_transport_for_test(
        &mut self,
        port: impl Into<String>,
        transport: Box<dyn LineTransport>,
    ) -> Result<NanoIdentity, NanoError> {
        if self.session.is_some() {
            return Err(NanoError::Busy);
        }
        let (port, identity, transport) = Self::probe_transport(port.into(), transport)?;
        self.start_session(port, identity.clone(), transport)?;
        Ok(identity)
    }

    fn probe_transport(
        port: String,
        mut transport: Box<dyn LineTransport>,
    ) -> Result<(String, NanoIdentity, Box<dyn LineTransport>), NanoError> {
        let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
        let ready = read_optional_ready(&mut *transport, Duration::from_millis(350))?;
        let mut next_id = 1_u32;
        retry_ping(&mut *transport, &mut next_id, deadline)?;
        let info_id = allocate_id(&mut next_id);
        transport
            .write_line(&format!("INFO {info_id}"))
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        let info_line = expect_ack_and(&mut *transport, info_id, "INFO", deadline, |line| {
            line.starts_with(&format!("INFO {info_id} "))
        })?;
        let identity = parse_identity(&info_line, Some(info_id))?;
        identity.require_supported()?;
        if let Some(ready) = ready {
            if ready != identity {
                return Err(NanoError::Identity(
                    "READY and INFO identities do not match".into(),
                ));
            }
        }
        let heartbeat_started = Instant::now();
        let heartbeat_deadline = heartbeat_started + HEARTBEAT_TIMEOUT;
        transport
            .write_line("HEARTBEAT 0")
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        wait_for_line(&mut *transport, heartbeat_deadline, |line| {
            line == "HBACK 0"
        })?;
        if heartbeat_started.elapsed() > HEARTBEAT_TIMEOUT {
            return Err(NanoError::Timeout(
                "initial heartbeat acknowledgement was late".into(),
            ));
        }
        Ok((port, identity, transport))
    }

    fn start_session(
        &mut self,
        port: String,
        identity: NanoIdentity,
        transport: Box<dyn LineTransport>,
    ) -> Result<(), NanoError> {
        let health = self.health.clone();
        set_health(&health, |state| {
            state.state = NanoConnectionState::Connected;
            state.port = Some(port);
            state.identity = Some(identity);
            state.status = None;
            state.last_heartbeat_rtt_ms = Some(0);
            state.last_error = None;
        });
        let (sender, receiver) = mpsc::channel();
        let (emergency_sender, emergency_receiver) = mpsc::channel();
        let closed = Arc::new(AtomicBool::new(false));
        let worker_closed = closed.clone();
        let worker_health = health.clone();
        let epoch=Arc::new(AtomicU64::new(0));let worker_epoch=epoch.clone();
        let worker = thread::Builder::new()
            .name("rts9060-nano".into())
            .spawn(move || {
                run_worker(
                    transport,
                    receiver,
                    emergency_receiver,
                    worker_health,
                    worker_closed,
                    worker_epoch,
                )
            })
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        self.session = Some(Session {
            epoch,
            sender,
            emergency_sender,
            worker: Some(worker),
            health,
            closed,
        });
        Ok(())
    }

    fn session(&self) -> Result<&Session, NanoError> {
        self.session.as_ref().ok_or(NanoError::NotConnected)
    }

    pub fn ping(&self) -> Result<(), NanoError> {
        self.session()?.call(WorkerCommand::Ping, COMMAND_TIMEOUT)
    }

    pub fn status(&self) -> Result<NanoStatus, NanoError> {
        self.session()?.call(WorkerCommand::Status, COMMAND_TIMEOUT)
    }

    pub fn rearm(&self) -> Result<NanoStatus, NanoError> {
        self.session()?.call(WorkerCommand::Rearm, COMMAND_TIMEOUT)
    }

    pub fn clear_fault(&self) -> Result<NanoStatus, NanoError> {
        self.session()?
            .call(WorkerCommand::ClearFault, COMMAND_TIMEOUT * 2)
    }

    pub fn home(&self) -> Result<NanoStatus, NanoError> {
        self.session()?
            .call(WorkerCommand::Home, HOME_TIMEOUT + COMMAND_TIMEOUT)
    }
    pub fn rearm_cancelled(&self,cancel:Arc<AtomicBool>)->Result<NanoStatus,NanoError>{self.session()?.call_cancelled(WorkerCommand::Rearm,COMMAND_TIMEOUT,cancel)}
    pub(crate) fn restore_reference_cancelled(&self,position:i64,cancel:Arc<AtomicBool>)->Result<NanoStatus,NanoError>{self.session()?.call_cancelled(|reply|WorkerCommand::RestoreReference(position,reply),COMMAND_TIMEOUT*3,cancel)}
    pub fn home_cancelled(&self,cancel:Arc<AtomicBool>)->Result<NanoStatus,NanoError>{self.session()?.call_cancelled(WorkerCommand::Home,HOME_TIMEOUT+COMMAND_TIMEOUT,cancel)}
    pub fn clear_fault_cancelled(&self,cancel:Arc<AtomicBool>)->Result<NanoStatus,NanoError>{self.session()?.call_cancelled(WorkerCommand::ClearFault,COMMAND_TIMEOUT*2,cancel)}
    pub fn execute_plan_cancelled(&self,plan:&MotionPlan,cancel:Arc<AtomicBool>)->Result<MoveOutcome,NanoError>{plan.validate()?;self.session()?.call_cancelled(|reply|WorkerCommand::ExecutePlan(plan.clone(),reply),MOVE_TIMEOUT+COMMAND_TIMEOUT,cancel)}
    pub fn capture_done_cancelled(&self,command_id:u32,cancel:Arc<AtomicBool>)->Result<NanoStatus,NanoError>{self.session()?.call_cancelled(|reply|WorkerCommand::CaptureDone(command_id,reply),COMMAND_TIMEOUT*2,cancel)}

    pub fn move_abs(&self, angle_mdeg: i32) -> Result<MoveTicket, NanoError> {
        planner::require_delta(angle_mdeg)?;
        self.session()?.call(
            |reply| WorkerCommand::MoveAbs(angle_mdeg, reply),
            MOVE_TIMEOUT + COMMAND_TIMEOUT,
        )
    }

    pub fn capture_done(&self, command_id: u32) -> Result<NanoStatus, NanoError> {
        self.session()?.call(
            |reply| WorkerCommand::CaptureDone(command_id, reply),
            COMMAND_TIMEOUT * 2,
        )
    }

    pub fn stop(&self) -> Result<(), NanoError> {
        self.session()?.stop_emergency()
    }

    pub(crate) fn request_stop(&self) -> Result<mpsc::Receiver<Result<(), NanoError>>, NanoError> {
        self.session()?.request_stop()
    }

    pub(crate) fn confirm_stop(receiver: mpsc::Receiver<Result<(), NanoError>>) -> Result<(), NanoError> {
        receiver.recv_timeout(STOP_TIMEOUT + Duration::from_millis(500))
            .map_err(|_| NanoError::Timeout("emergency STOP did not answer".into()))?
    }

    pub fn set_xray_warning(&self, enabled: bool) -> Result<(), NanoError> {
        self.session()?.call(
            |reply| WorkerCommand::XrayWarning(enabled, reply),
            COMMAND_TIMEOUT,
        )
    }

    pub(crate) fn set_xray_warning_cancelled(&self, enabled: bool, cancel: Arc<AtomicBool>) -> Result<(), NanoError> {
        self.session()?.call_cancelled(
            |reply| WorkerCommand::XrayWarning(enabled, reply),
            COMMAND_TIMEOUT,
            cancel,
        )
    }

    /// Stop and release the serial session. Warning clearing requires explicit domain OFF confirmation.
    pub fn disconnect(&mut self) {
        let Some(mut session) = self.session.take() else {
            return;
        };
        session.stop_best_effort();
        let _ = session.sender.send(WorkerCommand::Shutdown);
        if let Some(worker) = session.worker.take() {
            let _ = worker.join();
        }
        set_health(&session.health, |health| {
            health.state = NanoConnectionState::Disconnected;
            health.status = None;
            health.last_heartbeat_rtt_ms = None;
        });
    }

    pub fn move_rel(&self, delta_mdeg: i32) -> Result<MoveTicket, NanoError> {
        planner::require_delta(delta_mdeg)?;
        self.session()?.call(
            |reply| WorkerCommand::MoveRel(delta_mdeg, reply),
            MOVE_TIMEOUT + COMMAND_TIMEOUT,
        )
    }

    /// Rechecks the confirmed source and executes atomically on the serial owner.
    /// The reply carries the ticket plus the one qualified CAPTURE_HOLD STATUS.
    pub fn execute_plan(&self, plan: &MotionPlan) -> Result<MoveOutcome, NanoError> {
        plan.validate()?;
        self.session()?.call(
            |reply| WorkerCommand::ExecutePlan(plan.clone(), reply),
            MOVE_TIMEOUT + COMMAND_TIMEOUT,
        )
    }
}

impl Drop for NanoAdapter {
    fn drop(&mut self) {
        self.disconnect();
    }
}

enum WorkerCommand {
    Guarded(Box<WorkerCommand>,u64,Arc<AtomicBool>),
    Ping(mpsc::Sender<Result<(), NanoError>>),
    Status(mpsc::Sender<Result<NanoStatus, NanoError>>),
    Rearm(mpsc::Sender<Result<NanoStatus, NanoError>>),
    RestoreReference(i64, mpsc::Sender<Result<NanoStatus, NanoError>>),
    ClearFault(mpsc::Sender<Result<NanoStatus, NanoError>>),
    Home(mpsc::Sender<Result<NanoStatus, NanoError>>),
    MoveAbs(i32, mpsc::Sender<Result<MoveTicket, NanoError>>),
    MoveRel(i32, mpsc::Sender<Result<MoveTicket, NanoError>>),
    ExecutePlan(MotionPlan, mpsc::Sender<Result<MoveOutcome, NanoError>>),
    CaptureDone(u32, mpsc::Sender<Result<NanoStatus, NanoError>>),
    XrayWarning(bool, mpsc::Sender<Result<(), NanoError>>),
    Shutdown,
}

struct Worker {
    confirmed_stop_lines:VecDeque<String>,
    epoch:Arc<AtomicU64>,operation_epoch:Option<u64>,operation_cancel:Option<Arc<AtomicBool>>,
    transport: Box<dyn LineTransport>,
    receiver: mpsc::Receiver<WorkerCommand>,
    emergency_receiver: mpsc::Receiver<mpsc::Sender<Result<(), NanoError>>>,
    health: Arc<Mutex<NanoHealth>>,
    closed: Arc<AtomicBool>,
    next_id: u32,
    heartbeat_sequence: u32,
    next_heartbeat: Instant,
}

fn run_worker(
    transport: Box<dyn LineTransport>,
    receiver: mpsc::Receiver<WorkerCommand>,
    emergency_receiver: mpsc::Receiver<mpsc::Sender<Result<(), NanoError>>>,
    health: Arc<Mutex<NanoHealth>>,
    closed: Arc<AtomicBool>,
    epoch: Arc<AtomicU64>,
) {
    let mut worker = Worker {
        confirmed_stop_lines:VecDeque::new(),
        epoch,operation_epoch:None,operation_cancel:None,
        transport,
        receiver,
        emergency_receiver,
        health,
        closed,
        next_id: 1,
        heartbeat_sequence: 1,
        next_heartbeat: Instant::now() + HEARTBEAT_INTERVAL,
    };
    worker.run();
}

impl Worker {
    fn run(&mut self) {
        loop {
            if let Ok(reply) = self.emergency_receiver.try_recv() {
                let result = self.stop_protocol();
                let failed = result.is_err();
                let _ = reply.send(result);
                if failed {
                    self.fail(NanoError::Safety("emergency STOP failed".into()));
                    break;
                }
                continue;
            }
            let timeout = self
                .next_heartbeat
                .saturating_duration_since(Instant::now())
                .min(Duration::from_millis(50));
            let received=match self.receiver.recv_timeout(timeout){
                Ok(WorkerCommand::Guarded(command,epoch,cancel))=>{self.operation_epoch=Some(epoch);self.operation_cancel=Some(cancel);Ok(*command)},
                result=>{self.operation_epoch=None;self.operation_cancel=None;result}
            };
            let command_error = match received {
                Ok(WorkerCommand::Guarded(_,_,_))=>Some(NanoError::Safety("Nested Nano admission envelope".into())),
                Ok(WorkerCommand::Ping(reply)) => reply_and_error(reply, self.ping()),
                Ok(WorkerCommand::Status(reply)) => reply_and_error(reply, self.status()),
                Ok(WorkerCommand::Rearm(reply)) => reply_and_error(reply, self.rearm()),
                Ok(WorkerCommand::RestoreReference(position, reply)) => reply_and_error(reply, self.restore_reference(position)),
                Ok(WorkerCommand::ClearFault(reply)) => reply_and_error(reply, self.clear_fault()),
                Ok(WorkerCommand::Home(reply)) => reply_and_error(reply, self.home()),
                Ok(WorkerCommand::MoveAbs(angle_mdeg, reply)) => {
                    reply_and_error(reply, self.move_abs(angle_mdeg))
                }
                Ok(WorkerCommand::MoveRel(delta_mdeg, reply)) => {
                    reply_and_error(reply, self.move_rel(delta_mdeg))
                }
                Ok(WorkerCommand::ExecutePlan(plan, reply)) => {
                    reply_and_error(reply, self.execute_plan(&plan))
                }
                Ok(WorkerCommand::CaptureDone(command_id, reply)) => {
                    reply_and_error(reply, self.capture_done(command_id))
                }
                Ok(WorkerCommand::XrayWarning(enabled, reply)) => {
                    reply_and_error(reply, self.set_xray_warning(enabled))
                }
                Ok(WorkerCommand::Shutdown) | Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Err(mpsc::RecvTimeoutError::Timeout) => None,
            };
            self.operation_epoch=None;self.operation_cancel=None;
            if let Some(error) = command_error {
                self.fail(error);
                break;
            }
            if Instant::now() >= self.next_heartbeat {
                // Only a transport-level failure (port gone) ends the session.
                // A late or missing HBACK is recorded and retried 500 ms
                // later: USB contention during camera transfers must not
                // permanently kill an otherwise healthy link.
                match self.heartbeat() {
                    Ok(()) => {}
                    Err(error @ NanoError::Transport(_)) => {
                        self.fail(error);
                        break;
                    }
                    Err(error) => {
                        set_health(&self.health, |health| {
                            health.last_error = Some(error.to_string());
                        });
                    }
                }
                self.next_heartbeat = Instant::now() + HEARTBEAT_INTERVAL;
            }
            if let Err(error) = self.poll_async_line() {
                if matches!(error, NanoError::Transport(_)) {
                    self.fail(error);
                    break;
                }
                set_health(&self.health, |health| {
                    health.last_error = Some(error.to_string());
                });
            }
        }
        self.closed.store(true, Ordering::SeqCst);
    }

    fn fail(&self, error: NanoError) {
        set_health(&self.health, |health| {
            health.state = NanoConnectionState::Lost;
            health.status = None;
            health.last_error = Some(error.to_string());
        });
    }

    fn command_id(&mut self) -> u32 {
        allocate_id(&mut self.next_id)
    }

    fn command_lines(
        &mut self,
        command: &str,
        arguments: &str,
        timeout: Duration,
        terminal: impl Fn(&str, u32) -> bool,
    ) -> Result<(u32, String), NanoError> {
        let id = self.command_id();
        self.command_lines_with_id(id, command, arguments, timeout, terminal)
    }

    fn command_lines_with_id(
        &mut self,
        id: u32,
        command: &str,
        arguments: &str,
        timeout: Duration,
        terminal: impl Fn(&str, u32) -> bool,
    ) -> Result<(u32, String), NanoError> {
        self.require_active_operation(command,arguments)?;
        let request = if arguments.is_empty() {
            format!("{command} {id}")
        } else {
            format!("{command} {id} {arguments}")
        };
        self.transport
            .write_line(&request)
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        let deadline = Instant::now() + timeout;
        let mut acknowledged = false;
        let mut pending_heartbeat: Option<(u32, Instant)> = None;
        loop {
            self.require_active_operation(command,arguments)?;
            // STOP confirmation itself is bounded and must not recurse into
            // another STOP while multiple callers request the same safe action.
            let priority_stop = if command == "STOP" {
                None
            } else {
                self.emergency_receiver.try_recv().ok()
            };
            if let Some(reply) = priority_stop {
                let stop_result = self.stop_protocol();
                let stop_confirmed = stop_result.is_ok();
                let _ = reply.send(stop_result);
                if stop_confirmed && command=="XRAY_WARNING"&&arguments=="OFF" {
                    // STOP may consume this command's earlier ACK. Reissue only
                    // the safe OFF with the same bounded monotonic deadline.
                    let remaining=deadline.saturating_duration_since(Instant::now());
                    if remaining.is_zero(){return Err(NanoError::Timeout("warning OFF confirmation deadline".into()));}
                    let retry_id=self.command_id();
                    return self.command_lines_with_id(retry_id,command,arguments,remaining,terminal);
                }
                return Err(NanoError::Safety(if stop_confirmed {
                    format!("{command} interrupted by confirmed STOP")
                } else {
                    format!("{command} interrupted; STOP was not confirmed")
                }));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(NanoError::Timeout(format!("{command} {id}")));
            }
            if let Some((sequence, started)) = pending_heartbeat {
                if now.duration_since(started) >= HEARTBEAT_TIMEOUT {
                    return Err(NanoError::Timeout(format!("missing HBACK {sequence}")));
                }
            } else if now >= self.next_heartbeat {
                let sequence = self.heartbeat_sequence;
                self.heartbeat_sequence = self.heartbeat_sequence.wrapping_add(1).max(1);
                self.transport
                    .write_line(&format!("HEARTBEAT {sequence}"))
                    .map_err(|error| NanoError::Transport(error.to_string()))?;
                pending_heartbeat = Some((sequence, now));
            }
            let read_deadline = pending_heartbeat.map_or(deadline, |(_, started)| {
                deadline.min(started + HEARTBEAT_TIMEOUT)
            });
            let line = self.read_line(read_deadline.saturating_duration_since(Instant::now())
                .min(Duration::from_millis(100)))?;
            // OS I/O and thread scheduling can return after the requested read
            // slice. Recheck admission and both deadlines before accepting any
            // ACK, terminal reply or HBACK as current completion evidence.
            self.require_active_operation(command, arguments)?;
            let received_at = Instant::now();
            if received_at >= deadline {
                return Err(NanoError::Timeout(format!("{command} {id}")));
            }
            if let Some((sequence, started)) = pending_heartbeat {
                if received_at.duration_since(started) >= HEARTBEAT_TIMEOUT {
                    return Err(NanoError::Timeout(format!("missing or late HBACK {sequence}")));
                }
            }
            let Some(line) = line else {
                continue;
            };
            if let Some((sequence, started)) = pending_heartbeat {
                if line == format!("HBACK {sequence}") {
                    let rtt = started.elapsed();
                    set_health(&self.health, |health| {
                        health.last_heartbeat_rtt_ms = Some(rtt.as_millis() as u64)
                    });
                    pending_heartbeat = None;
                    self.next_heartbeat = Instant::now() + HEARTBEAT_INTERVAL;
                    continue;
                }
            }
            if line == format!("ACK {id} {command}") {
                acknowledged = true;
                continue;
            }
            if terminal(&line, id) {
                if !acknowledged {
                    return Err(NanoError::Protocol(format!(
                        "{command} terminal response arrived before ACK: {line}"
                    )));
                }
                return Ok((id, line));
            }
            // A duplicate of this session's ACK-verified STOP is historical
            // evidence. It cannot become a new fault or rewind a later HOME.
            if self.confirmed_stop_lines.contains(&line){continue;}
            if let Some(error) = command_failure(&line, id) {
                if line.starts_with("FAULT ")||line.starts_with("STOPPED ")||line=="BUTTON_STOP"{
                    let _=self.handle_async(line);
                }
                return Err(error);
            }
            self.handle_async(line)?;
        }
    }

    fn require_active_operation(&self,command:&str,arguments:&str)->Result<(),NanoError> {
        if command!="STOP" && !(command=="XRAY_WARNING"&&arguments=="OFF") && (self.operation_epoch.is_some_and(|epoch|epoch!=self.epoch.load(Ordering::SeqCst))||self.operation_cancel.as_ref().is_some_and(|cancel|cancel.load(Ordering::SeqCst))){return Err(NanoError::Safety(format!("{command} rejected: cancelled Nano operation generation")));}
        Ok(())
    }

    fn ping(&mut self) -> Result<(), NanoError> {
        self.command_lines("PING", "", COMMAND_TIMEOUT, |line, id| {
            line == format!("PONG {id}")
        })?;
        Ok(())
    }

    fn status(&mut self) -> Result<NanoStatus, NanoError> {
        let (_, line) = self.command_lines("STATUS", "", COMMAND_TIMEOUT, |line, id| {
            line.starts_with(&format!("STATUS {id} "))
        })?;
        let status = parse_status(&line)?;
        set_health(&self.health, |health| health.status = Some(status.clone()));
        Ok(status)
    }

    fn rearm(&mut self) -> Result<NanoStatus, NanoError> {
        self.command_lines("REARM", "", COMMAND_TIMEOUT, |line, id| {
            line == format!("OK {id} REARMED")
        })?;
        let status = self.status()?;
        if !status.rearmed || !matches!(status.state.as_str(), "IDLE" | "LOCKED") {
            return Err(NanoError::Safety(
                "REARM did not produce an idle rearmed controller".into(),
            ));
        }
        Ok(status)
    }

    fn restore_reference(&mut self, position: i64) -> Result<NanoStatus, NanoError> {
        if !self.health.lock().expect("Nano health mutex poisoned").identity.as_ref()
            .is_some_and(|identity| identity.capabilities.iter().any(|capability| capability == "RESTORE_REFERENCE")) {
            return Err(NanoError::Safety("REFERENCE_RESTORE_UNSUPPORTED: controller firmware cannot restore a stopped reference without HOME".into()));
        }
        let before = self.status()?;
        planner::verify_fixed_configuration(&before)?;
        if before.state != "IDLE" || !before.rearmed || before.capture_id != 0
            || before.position_pulses != position || before.target_pulses != position {
            return Err(NanoError::Safety("REFERENCE_RESTORE_POSITION_CHANGED: stopped position must match the confirmed recovery position".into()));
        }
        self.heartbeat()?;
        self.next_heartbeat = Instant::now() + HEARTBEAT_INTERVAL;
        self.command_lines("RESTORE_REFERENCE", &position.to_string(), COMMAND_TIMEOUT, |line, id| {
            line == format!("OK {id} REFERENCE_RESTORED POS={position}")
        })?;
        let status = self.status()?;
        planner::verify_ready(&status)?;
        if status.position_pulses != position || status.target_pulses != position || status.capture_id != 0 {
            return Err(NanoError::Safety("Reference restore did not retain the confirmed physical position".into()));
        }
        Ok(status)
    }

    fn home(&mut self) -> Result<NanoStatus, NanoError> {
        let before = self.status()?;
        planner::verify_fixed_configuration(&before)?;
        // CLEAR_FAULT resets the firmware heartbeat latch. Confirm a new,
        // correlated HBACK before every HOME, including back-to-back recovery.
        self.heartbeat()?;
        self.next_heartbeat = Instant::now() + HEARTBEAT_INTERVAL;
        self.command_lines("HOME", "", HOME_TIMEOUT, |line, id| {
            line == format!("HOME_DONE {id} POS=0")
        })?;
        let status = self.status()?;
        if status.state != "IDLE"
            || !status.rearmed
            || !status.homed
            || !status.reference_valid
            || status.position_pulses != 0
            || status.target_pulses != 0
            || status.capture_id != 0
        {
            return Err(NanoError::Safety(
                "HOME completed without a valid idle reference".into(),
            ));
        }
        planner::verify_fixed_configuration(&status)?;
        Ok(status)
    }

    fn clear_fault(&mut self) -> Result<NanoStatus, NanoError> {
        self.command_lines("CLEAR_FAULT", "", COMMAND_TIMEOUT, |line, id| {
            line == format!("OK {id} FAULT_CLEARED")
        })?;
        let status = self.status()?;
        if status.state != "LOCKED" || status.rearmed || status.homed || status.reference_valid {
            return Err(NanoError::Safety(
                "CLEAR_FAULT did not restore a locked invalid-reference state".into(),
            ));
        }
        Ok(status)
    }

    fn move_abs(&mut self, angle_mdeg: i32) -> Result<MoveTicket, NanoError> {
        planner::require_delta(angle_mdeg)?;
        let source = self.status()?;
        planner::verify_ready(&source)?;
        let target = -planner::pulses_for_forward_mdeg((-angle_mdeg) % 360_000);
        if target > source.position_pulses {
            return Err(NanoError::Safety("MOVE_ABS would reverse from the confirmed unwrapped position; use the phase planner".into()));
        }
        self.move_command("MOVE_ABS", angle_mdeg, target)
            .map(|(ticket, _)| ticket)
    }

    fn move_rel(&mut self, delta_mdeg: i32) -> Result<MoveTicket, NanoError> {
        planner::require_delta(delta_mdeg)?;
        let source = self.status()?;
        planner::verify_ready(&source)?;
        self.move_rel_from(&source, delta_mdeg)
            .map(|(ticket, _)| ticket)
    }

    fn move_rel_from(
        &mut self,
        source: &NanoStatus,
        delta_mdeg: i32,
    ) -> Result<(MoveTicket, NanoStatus), NanoError> {
        let target = source.position_pulses - planner::pulses_for_forward_mdeg(-delta_mdeg);
        if target < -planner::MAX_POSITION_PULSES {
            return Err(NanoError::Safety(
                "MOVE_REL exceeds the recovered candidate range".into(),
            ));
        }
        self.move_command("MOVE_REL", delta_mdeg, target)
    }

    fn execute_plan(&mut self, plan: &MotionPlan) -> Result<MoveOutcome, NanoError> {
        plan.validate()?;
        let source = self.status()?;
        planner::verify_ready(&source)?;
        if source.position_pulses != plan.from_pulses {
            return Err(NanoError::Safety(
                "confirmed Nano source changed after motion planning".into(),
            ));
        }
        let (ticket, ready_status) = self.move_rel_from(&source, plan.protocol_delta_mdeg)?;
        // The post-READY STATUS is read once and qualified here; the same evidence
        // is returned upward so the coordinator does not repeat this query.
        planner::verify_plan_capture_hold(plan, &ticket, &ready_status)?;
        Ok(MoveOutcome {
            ticket,
            ready_status,
        })
    }

    fn move_command(
        &mut self,
        command: &str,
        angle_mdeg: i32,
        expected_target: i64,
    ) -> Result<(MoveTicket, NanoStatus), NanoError> {
        let (command_id, line) = self.command_lines(
            command,
            &angle_mdeg.to_string(),
            MOVE_TIMEOUT,
            |line, id| line.starts_with(&format!("READY_TO_CAPTURE {id} POS=")),
        )?;
        let position_pulses = line
            .split_once(" POS=")
            .and_then(|(_, value)| value.parse::<i64>().ok())
            .ok_or_else(|| NanoError::Protocol(format!("invalid READY_TO_CAPTURE: {line}")))?;
        let status = self.status()?;
        if status.state != "CAPTURE_HOLD"
            || status.capture_id != command_id
            || status.position_pulses != position_pulses
            || status.position_pulses != expected_target
            || status.target_pulses != expected_target
            || !status.rearmed
            || !status.homed
            || !status.reference_valid
        {
            return Err(NanoError::Safety(format!(
                "{command} did not end in a verified planned CAPTURE_HOLD"
            )));
        }
        planner::verify_fixed_configuration(&status)?;
        Ok((
            MoveTicket {
                command_id,
                angle_mdeg,
                position_pulses,
            },
            status,
        ))
    }

    fn capture_done(&mut self, command_id: u32) -> Result<NanoStatus, NanoError> {
        let held = self.status()?;
        planner::verify_fixed_configuration(&held)?;
        if held.state != "CAPTURE_HOLD" || held.capture_id != command_id {
            return Err(NanoError::Safety(
                "CAPTURE_DONE requires the confirmed matching move ticket".into(),
            ));
        }
        self.command_lines_with_id(
            command_id,
            "CAPTURE_DONE",
            "",
            COMMAND_TIMEOUT,
            |line, id| line == format!("IDLE {id} CAPTURE_RELEASED"),
        )?;
        let status = self.status()?;
        if status.state != "IDLE"
            || status.capture_id != 0
            || !status.rearmed
            || !status.homed
            || !status.reference_valid
            || status.position_pulses != held.position_pulses
            || status.target_pulses != held.target_pulses
        {
            return Err(NanoError::Safety(
                "CAPTURE_DONE did not restore a verified IDLE state".into(),
            ));
        }
        planner::verify_fixed_configuration(&status)?;
        Ok(status)
    }

    fn stop_protocol(&mut self) -> Result<(), NanoError> {
        let result = self.command_lines("STOP", "", STOP_TIMEOUT, |line, id| {
            line.starts_with(&format!("STOPPED {id} "))
        });
        if let Ok((_,line))=result.as_ref(){self.confirmed_stop_lines.push_back(line.clone());if self.confirmed_stop_lines.len()>32{self.confirmed_stop_lines.pop_front();}}
        set_health(&self.health, |health| health.status = None);
        result.map(|_| ())
    }

    fn set_xray_warning(&mut self, enabled: bool) -> Result<(), NanoError> {
        let state = if enabled { "ON" } else { "OFF" };
        self.command_lines("XRAY_WARNING", state, COMMAND_TIMEOUT, |line, id| {
            line == format!("OK {id} XRAY_WARNING={state}")
        })?;
        Ok(())
    }

    fn heartbeat(&mut self) -> Result<(), NanoError> {
        self.require_active_operation("HEARTBEAT", "")?;
        let sequence = self.heartbeat_sequence;
        self.heartbeat_sequence = self.heartbeat_sequence.wrapping_add(1).max(1);
        let started = Instant::now();
        self.transport
            .write_line(&format!("HEARTBEAT {sequence}"))
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        let deadline = started + HEARTBEAT_TIMEOUT;
        loop {
            self.require_active_operation("HEARTBEAT", "")?;
            if let Ok(reply) = self.emergency_receiver.try_recv() {
                let result = self.stop_protocol();
                let confirmed = result.is_ok();
                let _ = reply.send(result);
                if confirmed {
                    if self.operation_epoch.is_some() {
                        return Err(NanoError::Safety("HOME heartbeat interrupted by confirmed STOP".into()));
                    }
                    return Ok(());
                }
                return Err(NanoError::Safety(
                    "heartbeat wait interrupted; STOP unconfirmed".into(),
                ));
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err(NanoError::Timeout(format!("missing HBACK {sequence}")));
            }
            let line = self.read_line(remaining.min(Duration::from_millis(100)))?;
            let Some(line) = line else {
                if Instant::now() >= deadline {
                    return Err(NanoError::Timeout(format!("missing HBACK {sequence}")));
                }
                continue;
            };
            if line == format!("HBACK {sequence}") {
                let rtt = started.elapsed();
                if rtt > HEARTBEAT_TIMEOUT {
                    return Err(NanoError::Timeout(format!(
                        "late HBACK {sequence} after {} ms",
                        rtt.as_millis()
                    )));
                }
                set_health(&self.health, |health| {
                    health.last_heartbeat_rtt_ms = Some(rtt.as_millis() as u64)
                });
                return Ok(());
            }
            self.handle_async(line)?;
        }
    }

    fn poll_async_line(&mut self) -> Result<(), NanoError> {
        if let Some(line) = self.read_line(Duration::from_millis(1))? {
            self.handle_async(line)?;
        }
        Ok(())
    }

    fn read_line(&mut self, timeout: Duration) -> Result<Option<String>, NanoError> {
        self.transport
            .read_line(timeout)
            .map_err(|error| NanoError::Transport(error.to_string()))
    }

    fn handle_async(&mut self, line: String) -> Result<(), NanoError> {
        if self.confirmed_stop_lines.contains(&line){return Ok(());}
        if line
            .strip_prefix("HBACK ")
            .is_some_and(|value| value.parse::<u32>().is_ok())
        {
            // A valid acknowledgement may arrive just after its bounded RTT
            // window and before the next command response. It must not satisfy
            // a newer heartbeat, but it is not a protocol violation either.
            return Ok(());
        }
        // Older controllers can still send HOME_REQUEST and BUTTON_STOP.
        // A HOME request is informational; an unsolicited STOP fails closed.
        if line.starts_with("HOME_PHASE ") || line.starts_with("HOME_REQUEST ") {
            return Ok(());
        }
        if line.starts_with("FAULT ") || line.starts_with("STOPPED ") || line == "BUTTON_STOP" {
            set_health(&self.health, |health| {
                health.state = NanoConnectionState::Fault;
                health.status = None;
                health.last_error = Some(line.clone());
            });
            return Err(NanoError::Safety(line));
        }
        // Stale or unexpected lines (late responses from an already-failed
        // command, noise, out-of-order ERR for another id) are recorded but
        // never abort the in-flight command or the session.
        set_health(&self.health, |health| {
            health.last_error = Some(format!("ignored asynchronous line: {line}"));
        });
        Ok(())
    }
}

fn reply_and_error<T>(
    reply: mpsc::Sender<Result<T, NanoError>>,
    result: Result<T, NanoError>,
) -> Option<NanoError> {
    match result {
        Ok(value) => {
            let _ = reply.send(Ok(value));
            None
        }
        Err(error) => {
            // Command-level failures (device ERR responses, safety rejections,
            // per-command timeouts) are returned to the caller but keep the
            // session alive so recovery (STATUS/REARM/HOME) remains possible.
            // Only transport failures invalidate the session permanently.
            let fatal = matches!(error, NanoError::Transport(_));
            let _ = reply.send(Err(error));
            if fatal {
                Some(NanoError::Safety(
                    "session invalidated: transport failure".into(),
                ))
            } else {
                None
            }
        }
    }
}

fn set_health(health: &Arc<Mutex<NanoHealth>>, update: impl FnOnce(&mut NanoHealth)) {
    if let Ok(mut state) = health.lock() {
        update(&mut state);
    }
}

fn is_ch340(port: &SerialPortInfo) -> bool {
    matches!(
        &port.port_type,
        SerialPortType::UsbPort(usb) if CH340_IDS.contains(&(usb.vid, usb.pid))
    )
}

fn allocate_id(next_id: &mut u32) -> u32 {
    let id = (*next_id).max(1);
    *next_id = (*next_id).wrapping_add(1).max(1);
    id
}

fn read_optional_ready(
    transport: &mut dyn LineTransport,
    timeout: Duration,
) -> Result<Option<NanoIdentity>, NanoError> {
    let deadline = Instant::now() + timeout;
    loop {
        if Instant::now() >= deadline {
            return Ok(None);
        }
        match transport
            .read_line((deadline - Instant::now()).min(Duration::from_millis(50)))
            .map_err(|error| NanoError::Transport(error.to_string()))?
        {
            Some(line) if line.starts_with("READY ") => {
                return parse_identity(&line, None).map(Some)
            }
            Some(_) => {}
            None => {}
        }
    }
}

fn retry_ping(
    transport: &mut dyn LineTransport,
    next_id: &mut u32,
    deadline: Instant,
) -> Result<(), NanoError> {
    loop {
        if Instant::now() >= deadline {
            return Err(NanoError::Timeout("controller did not answer PING".into()));
        }
        let id = allocate_id(next_id);
        transport
            .write_line(&format!("PING {id}"))
            .map_err(|error| NanoError::Transport(error.to_string()))?;
        let attempt_deadline = (Instant::now() + Duration::from_millis(350)).min(deadline);
        let mut acknowledged = false;
        while Instant::now() < attempt_deadline {
            let Some(line) = transport
                .read_line((attempt_deadline - Instant::now()).min(Duration::from_millis(50)))
                .map_err(|error| NanoError::Transport(error.to_string()))?
            else {
                continue;
            };
            if line == format!("ACK {id} PING") {
                acknowledged = true;
            } else if line == format!("PONG {id}") && acknowledged {
                return Ok(());
            } else if let Some(error) = command_failure(&line, id) {
                return Err(error);
            }
        }
    }
}

fn expect_ack_and(
    transport: &mut dyn LineTransport,
    id: u32,
    command: &str,
    deadline: Instant,
    terminal: impl Fn(&str) -> bool,
) -> Result<String, NanoError> {
    let mut acknowledged = false;
    loop {
        if Instant::now() >= deadline {
            return Err(NanoError::Timeout(format!("{command} {id}")));
        }
        let Some(line) = transport
            .read_line((deadline - Instant::now()).min(Duration::from_millis(100)))
            .map_err(|error| NanoError::Transport(error.to_string()))?
        else {
            continue;
        };
        if line == format!("ACK {id} {command}") {
            acknowledged = true;
        } else if let Some(error) = command_failure(&line, id) {
            return Err(error);
        } else if terminal(&line) {
            if !acknowledged {
                return Err(NanoError::Protocol(format!(
                    "{command} terminal response arrived before ACK: {line}"
                )));
            }
            return Ok(line);
        }
    }
}

fn wait_for_line(
    transport: &mut dyn LineTransport,
    deadline: Instant,
    predicate: impl Fn(&str) -> bool,
) -> Result<String, NanoError> {
    loop {
        if Instant::now() >= deadline {
            return Err(NanoError::Timeout(
                "expected response was not received".into(),
            ));
        }
        if let Some(line) = transport
            .read_line((deadline - Instant::now()).min(Duration::from_millis(100)))
            .map_err(|error| NanoError::Transport(error.to_string()))?
        {
            if line.starts_with("ERR ")
                || line.starts_with("FAULT ")
                || line.starts_with("STOPPED ")
            {
                return Err(NanoError::Protocol(line));
            }
            if predicate(&line) {
                return Ok(line);
            }
        }
    }
}

fn command_failure(line: &str, id: u32) -> Option<NanoError> {
    if line.starts_with(&format!("ERR {id} ")) {
        Some(NanoError::Protocol(line.into()))
    } else if line.starts_with("ERR ") {
        Some(NanoError::Protocol(line.into()))
    } else if line.starts_with("FAULT ") || line.starts_with("STOPPED ") || line == "BUTTON_STOP" {
        Some(NanoError::Safety(line.into()))
    } else {
        None
    }
}

fn parse_identity(line: &str, info_id: Option<u32>) -> Result<NanoIdentity, NanoError> {
    let tokens = line.split_whitespace().collect::<Vec<_>>();
    let start = match info_id {
        Some(id)
            if tokens.first() == Some(&"INFO")
                && tokens.get(1).and_then(|token| token.parse::<u32>().ok()) == Some(id) =>
        {
            2
        }
        None if tokens.first() == Some(&"READY") => 1,
        _ => {
            return Err(NanoError::Protocol(format!(
                "invalid identity line: {line}"
            )))
        }
    };
    let fields = parse_fields(&tokens[start..])?;
    let capabilities = required_field(&fields, "CAPS")?
        .split(',')
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .collect();
    Ok(NanoIdentity {
        device: required_field(&fields, "DEVICE")?.to_owned(),
        version: required_field(&fields, "VERSION")?.to_owned(),
        protocol: parse_field(&fields, "PROTOCOL")?,
        build: required_field(&fields, "BUILD")?.to_owned(),
        buzzer_installed: match required_field(&fields, "BUZZER")? {
            "1" => true,
            "0" => false,
            value => return Err(NanoError::Protocol(format!("invalid BUZZER value {value}"))),
        },
        capabilities,
    })
}

fn parse_status(line: &str) -> Result<NanoStatus, NanoError> {
    let tokens = line.split_whitespace().collect::<Vec<_>>();
    if tokens.first() != Some(&"STATUS") || tokens.len() < 3 {
        return Err(NanoError::Protocol(format!("invalid STATUS line: {line}")));
    }
    let fields = parse_fields(&tokens[2..])?;
    Ok(NanoStatus {
        state: required_field(&fields, "state")?.to_owned(),
        position_pulses: parse_field(&fields, "pos")?,
        target_pulses: parse_field(&fields, "target")?,
        microsteps: parse_field(&fields, "microsteps")?,
        pulses_per_rev: parse_field(&fields, "ppr")?,
        reference_valid: parse_bool_field(&fields, "reference")?,
        homed: parse_bool_field(&fields, "homed")?,
        rearmed: parse_bool_field(&fields, "rearmed")?,
        hall_active: parse_bool_field(&fields, "hall")?,
        capture_id: parse_field(&fields, "capture_id")?,
    })
}

fn parse_fields<'a>(tokens: &'a [&'a str]) -> Result<HashMap<&'a str, &'a str>, NanoError> {
    let mut fields = HashMap::new();
    for token in tokens {
        let (key, value) = token
            .split_once('=')
            .ok_or_else(|| NanoError::Protocol(format!("invalid field {token}")))?;
        if key.is_empty() || value.is_empty() || fields.insert(key, value).is_some() {
            return Err(NanoError::Protocol(format!(
                "invalid duplicate field {token}"
            )));
        }
    }
    Ok(fields)
}

fn required_field<'a>(fields: &'a HashMap<&str, &str>, key: &str) -> Result<&'a str, NanoError> {
    fields
        .get(key)
        .copied()
        .ok_or_else(|| NanoError::Protocol(format!("missing field {key}")))
}

fn parse_field<T>(fields: &HashMap<&str, &str>, key: &str) -> Result<T, NanoError>
where
    T: std::str::FromStr,
{
    required_field(fields, key)?
        .parse()
        .map_err(|_| NanoError::Protocol(format!("invalid numeric field {key}")))
}

fn parse_bool_field(fields: &HashMap<&str, &str>, key: &str) -> Result<bool, NanoError> {
    match required_field(fields, key)? {
        "1" => Ok(true),
        "0" => Ok(false),
        _ => Err(NanoError::Protocol(format!("invalid boolean field {key}"))),
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    #[test]
    fn serial_line_limit_also_rejects_a_complete_oversized_line() {
        let mut bytes = vec![b'x'; MAX_LINE_BYTES + 1];
        bytes.extend(b"\nACK 1 PING\n");
        let result = take_buffered_line(&mut bytes);
        assert!(matches!(result, Err(ref error) if error.kind() == io::ErrorKind::InvalidData));
        assert!(bytes.is_empty());
    }

    #[test]
    fn serial_line_limit_preserves_fragments_and_multiple_bounded_lines() {
        let mut bytes = b"ACK 1".to_vec();
        assert_eq!(take_buffered_line(&mut bytes).unwrap(), None);
        bytes.extend(b" PING\r\nPONG 1\n");
        assert_eq!(take_buffered_line(&mut bytes).unwrap().as_deref(), Some("ACK 1 PING"));
        assert_eq!(take_buffered_line(&mut bytes).unwrap().as_deref(), Some("PONG 1"));
        let line = "x".repeat(MAX_LINE_BYTES);
        bytes.extend(format!("{line}\n{line}\n").as_bytes());
        for _ in 0..2 {
            assert_eq!(take_buffered_line(&mut bytes).unwrap().as_deref(), Some(line.as_str()));
        }
        bytes.extend(vec![b'x'; MAX_LINE_BYTES + 1]);
        assert_eq!(take_buffered_line(&mut bytes).unwrap_err().kind(), io::ErrorKind::InvalidData);
        assert!(bytes.is_empty());
    }

    #[test]
    fn the_unified_settle_contract_is_reported_from_the_advertised_capabilities() {
        let mut identity = NanoIdentity {
            device: EXPECTED_DEVICE.into(),
            version: "2.2.0".into(),
            protocol: EXPECTED_PROTOCOL,
            build: "20261010".into(),
            buzzer_installed: true,
            capabilities: vec!["HEARTBEAT_ACK".into(), MOVE_SETTLE_CAPABILITY.into()],
        };
        assert!(identity.advertises_move_settle_150ms());
        // An older controller keeps working; it just does not claim the contract.
        identity
            .capabilities
            .retain(|capability| capability != MOVE_SETTLE_CAPABILITY);
        assert!(!identity.advertises_move_settle_150ms());
    }
    use std::sync::{Arc, Mutex};

    #[derive(Default)]
    struct FakeState {
        card_firmware:bool,
        protocol_events:Vec<String>,
        warning_response_delay:Duration,
        delayed_host_stop:Option<String>,
        replay_stop_on_warning:bool,
        queue: VecDeque<String>,
        writes: Vec<String>,
        rearmed: bool,
        homed: bool,
        heartbeat_received: bool,
        drop_heartbeats: bool,
        wrong_device: bool,
        delay_home_until_heartbeat: bool,
        pending_home_id: Option<String>,
        position_pulses: i64,
        capture_id: u32,
        hold_move: bool,
        arrival_offset: i64,
        wrong_pulse_scale: bool,
        restore_supported: bool,
    }

    struct FakeTransport {
        state: Arc<Mutex<FakeState>>,
    }

    impl FakeTransport {
        fn new(state: Arc<Mutex<FakeState>>) -> Self {
            let mut initial = state.lock().unwrap();
            let mut identity = identity_line("READY", false);
            if initial.card_firmware {identity=card_identity_line(identity);}
            if initial.restore_supported { identity.push_str(",RESTORE_REFERENCE"); }
            initial.queue.push_back(identity);
            drop(initial);
            Self { state }
        }
    }

    impl LineTransport for FakeTransport {
        fn write_line(&mut self, line: &str) -> io::Result<()> {
            let mut state = self.state.lock().unwrap();
            state.protocol_events.push(format!("TX {line}"));
            state.writes.push(line.into());
            let parts = line.split_whitespace().collect::<Vec<_>>();
            match parts.as_slice() {
                ["PING", id] => {
                    state.queue.push_back(format!("ACK {id} PING"));
                    state.queue.push_back(format!("PONG {id}"));
                }
                ["INFO", id] => {
                    let wrong_device = state.wrong_device;
                    state.queue.push_back(format!("ACK {id} INFO"));
                    let mut identity = identity_line(&format!("INFO {id}"), wrong_device);
                    if state.card_firmware {identity=card_identity_line(identity);}
                    if state.restore_supported { identity.push_str(",RESTORE_REFERENCE"); }
                    state.queue.push_back(identity);
                }
                ["HEARTBEAT", sequence] if !state.drop_heartbeats => {
                    state.heartbeat_received = true;
                    state.queue.push_back(format!("HBACK {sequence}"));
                    if let Some(id) = state.pending_home_id.take() {
                        state.homed = true;
                        state.queue.push_back(format!("HOME_DONE {id} POS=0"));
                    }
                }
                ["STATUS", id] => {
                    let rearmed = state.rearmed;
                    let homed = state.homed;
                    let position = state.position_pulses;
                    let capture_id = state.capture_id;
                    state.queue.push_back(format!("ACK {id} STATUS"));
                    let mut line = status_line(id, rearmed, homed, position, capture_id);
                    if state.wrong_pulse_scale {
                        line = line.replace("microsteps=8 ppr=96000", "microsteps=16 ppr=192000");
                    }
                    state.queue.push_back(line);
                }
                ["REARM", id] => {
                    state.rearmed = true;
                    state.queue.push_back(format!("ACK {id} REARM"));
                    state.queue.push_back(format!("OK {id} REARMED"));
                }
                ["RESTORE_REFERENCE", id, position] => {
                    let position = position.parse::<i64>().unwrap();
                    if state.restore_supported && state.rearmed && state.heartbeat_received
                        && state.capture_id == 0 && state.position_pulses == position {
                        state.homed = true;
                        state.queue.push_back(format!("ACK {id} RESTORE_REFERENCE"));
                        state.queue.push_back(format!("OK {id} REFERENCE_RESTORED POS={position}"));
                    } else {
                        state.queue.push_back(format!("ERR {id} REFERENCE_RESTORE_POSITION_CHANGED"));
                    }
                }
                ["HOME", id] => {
                    if !state.rearmed {
                        state.queue.push_back(format!("ERR {id} NOT_REARMED"));
                    } else if !state.heartbeat_received {
                        state.queue.push_back(format!("ERR {id} HEARTBEAT_REQUIRED"));
                    } else {
                        state.queue.push_back(format!("ACK {id} HOME"));
                        state
                            .queue
                            .push_back("HOME_PHASE HOME_SEARCH_FAST limit=120000".into());
                        if state.delay_home_until_heartbeat {
                            state.pending_home_id = Some((*id).to_owned());
                        } else {
                            state.homed = true;
                            state.position_pulses = 0;
                            state.queue.push_back(format!("HOME_DONE {id} POS=0"));
                        }
                    }
                }
                ["XRAY_WARNING", id, state_value] => {
                    if !state.warning_response_delay.is_zero(){thread::sleep(state.warning_response_delay);}
                    state.queue.push_back(format!("ACK {id} XRAY_WARNING"));
                    if state.replay_stop_on_warning{if let Some(stopped)=state.delayed_host_stop.clone(){state.queue.push_back(stopped.clone());state.queue.push_back(stopped);}}
                    state
                        .queue
                        .push_back(format!("OK {id} XRAY_WARNING={state_value}"));
                }
                ["CLEAR_FAULT", id] => {
                    state.heartbeat_received = false;
                    state.rearmed = false;
                    state.homed = false;
                    state.capture_id = 0;
                    state.queue.push_back(format!("ACK {id} CLEAR_FAULT"));
                    state.queue.push_back(format!("OK {id} FAULT_CLEARED"));
                }
                [command @ ("MOVE_ABS" | "MOVE_REL"), id, angle] => {
                    if !state.rearmed || !state.homed {
                        state
                            .queue
                            .push_back(format!("ERR {id} REFERENCE_REQUIRED"));
                    } else {
                        let angle = angle.parse::<i64>().unwrap();
                        let magnitude = angle.unsigned_abs();
                        let pulses = ((if *command == "MOVE_ABS" {
                            magnitude % 360000
                        } else {
                            magnitude
                        }) * 96000
                            + 180000)
                            / 360000;
                        let signed = pulses as i64 * if angle < 0 { -1 } else { 1 };
                        let target = if *command == "MOVE_REL" {
                            state.position_pulses + signed
                        } else {
                            signed
                        };
                        if target > state.position_pulses {
                            state.queue.push_back(format!("ERR {id} REVERSE_FORBIDDEN"));
                            return Ok(());
                        }
                        state.position_pulses = target;
                        state.capture_id = id.parse().unwrap();
                        let position = state.position_pulses + state.arrival_offset;
                        state.queue.push_back(format!("ACK {id} {command}"));
                        if !state.hold_move {
                            state
                                .queue
                                .push_back(format!("READY_TO_CAPTURE {id} POS={position}"));
                        }
                    }
                }
                ["CAPTURE_DONE", id] => {
                    if state.capture_id != id.parse::<u32>().unwrap() {
                        state
                            .queue
                            .push_back(format!("ERR {id} CAPTURE_ID_MISMATCH"));
                    } else {
                        state.capture_id = 0;
                        state.queue.push_back(format!("ACK {id} CAPTURE_DONE"));
                        state.queue.push_back(format!("IDLE {id} CAPTURE_RELEASED"));
                    }
                }
                ["STOP", id] => {
                    state.rearmed = false;
                    state.homed = false;
                    state.capture_id = 0;
                    state.queue.push_back(format!("ACK {id} STOP"));
                    let stopped=format!("STOPPED {id} POSITION_UNKNOWN reason=HOST_STOP");state.delayed_host_stop=Some(stopped.clone());state.queue.push_back(stopped);
                }
                _ => {}
            }
            Ok(())
        }

        fn read_line(&mut self, timeout: Duration) -> io::Result<Option<String>> {
            let deadline = Instant::now() + timeout;
            loop {
                {let mut state=self.state.lock().unwrap();if let Some(line)=state.queue.pop_front(){state.protocol_events.push(format!("RX {line}"));return Ok(Some(line));}}
                if Instant::now() >= deadline {
                    return Ok(None);
                }
                thread::sleep(Duration::from_millis(1));
            }
        }
    }

    fn identity_line(prefix: &str, wrong_device: bool) -> String {
        format!(
            "{prefix} DEVICE={} VERSION=2.1.0 PROTOCOL=2 BUILD=20260918 BUZZER=1 CAPS=HEARTBEAT_ACK,XRAY_WARNING",
            if wrong_device { "OTHER_DEVICE" } else { EXPECTED_DEVICE }
        )
    }

    fn card_identity_line(identity: String) -> String {
        let identity = identity
            .replace("VERSION=2.1.0", &format!("VERSION={}", crate::scan::CARD_FIRMWARE_VERSION))
            .replace("BUILD=20260918", &format!("BUILD={}", crate::scan::CARD_FIRMWARE_BUILD));
        format!("{identity},MOVE_SETTLE_150MS,MOVE_RAMP_4MS")
    }

    fn status_line(
        id: &str,
        rearmed: bool,
        homed: bool,
        position_pulses: i64,
        capture_id: u32,
    ) -> String {
        format!(
            "STATUS {id} state={} pos={position_pulses} target={position_pulses} microsteps=8 ppr=96000 reference={} homed={} rearmed={} hall=0 capture_id={capture_id}",
            if capture_id != 0 { "CAPTURE_HOLD" } else if rearmed { "IDLE" } else { "LOCKED" },
            u8::from(homed),
            u8::from(homed),
            u8::from(rearmed)
        )
    }

    #[test]
    fn identity_requires_device_and_all_capabilities() {
        let identity = parse_identity(&identity_line("READY", false), None).unwrap();
        identity.require_supported().unwrap();
        assert_eq!(identity.device, EXPECTED_DEVICE);
        assert_eq!(identity.version, "2.1.0");
        assert_eq!(identity.protocol, 2);
    }

    #[test]
    fn wrong_device_is_rejected_before_session_start() {
        let state = Arc::new(Mutex::new(FakeState {
            wrong_device: true,
            ..FakeState::default()
        }));
        let transport = FakeTransport::new(state);
        let mut adapter = NanoAdapter::new();
        let error = adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap_err();
        assert!(matches!(error, NanoError::Identity(_)));
        assert_eq!(adapter.health().state, NanoConnectionState::Disconnected);
    }

    fn ch340_port() -> SerialPortInfo {
        SerialPortInfo {
            port_name: "COM8".into(),
            port_type: SerialPortType::UsbPort(serialport::UsbPortInfo {
                vid: 0x1A86,
                pid: 0x7523,
                serial_number: None,
                manufacturer: None,
                product: None,
            }),
        }
    }

    #[test]
    fn discovery_accepts_ch340_and_the_reported_controller_identity() {
        let state = Arc::new(Mutex::new(FakeState {
            card_firmware: true,
            restore_supported: true,
            ..FakeState::default()
        }));
        let mut adapter = NanoAdapter::new();
        let identity = adapter
            .connect_ports(|| Ok(vec![ch340_port()]), |port| {
                assert_eq!(port, "COM8");
                Ok(Box::new(FakeTransport::new(state.clone())))
            })
            .unwrap();
        let reported = parse_identity(
            "INFO 12 DEVICE=RTS9060_NANO VERSION=2.3.0 PROTOCOL=2 BUILD=20261205 BUZZER=1 CAPS=HEARTBEAT_ACK,XRAY_WARNING,RESTORE_REFERENCE,MOVE_SETTLE_150MS,MOVE_RAMP_4MS",
            Some(12),
        )
        .unwrap();
        reported.require_supported().unwrap();
        assert_eq!(identity.version, reported.version);
        assert_eq!(identity.build, reported.build);
        assert!(identity.advertises_move_settle_150ms());
        assert_eq!(adapter.status().unwrap().state, "LOCKED");
        assert_eq!(adapter.health().state, NanoConnectionState::Connected);
    }

    #[test]
    fn discovery_reports_no_serial_device_on_empty_enumeration() {
        let mut adapter = NanoAdapter::new();
        let error = adapter
            .connect_ports(|| Ok(vec![]), |_| panic!("no port may be opened"))
            .unwrap_err();
        assert!(matches!(error, NanoError::NoSerialDevice));
        assert!(error.to_string().starts_with("NANO_NO_SERIAL_DEVICE: "));
        assert_eq!(adapter.health().last_error.as_deref(), Some(error.to_string().as_str()));
        assert_eq!(adapter.health().state, NanoConnectionState::Disconnected);
    }

    #[test]
    fn discovery_reports_observed_ports_outside_the_allowlist() {
        let mut other_usb = ch340_port();
        let SerialPortType::UsbPort(usb) = &mut other_usb.port_type else { unreachable!() };
        usb.pid = 0xFFFF;
        let unknown = SerialPortInfo { port_name: "COM3".into(), port_type: SerialPortType::Unknown };
        let mut adapter = NanoAdapter::new();
        let error = adapter
            .connect_ports(|| Ok(vec![other_usb, unknown]), |_| panic!("excluded port must not be opened"))
            .unwrap_err();
        assert!(matches!(error, NanoError::NoCompatiblePort(_)));
        let message = error.to_string();
        assert!(message.starts_with("NANO_NO_COMPATIBLE_PORT: "));
        assert!(message.ends_with("COM3 (VID:PID unavailable), COM8 (1A86:FFFF)"));
        assert_eq!(adapter.health().last_error.as_deref(), Some(message.as_str()));
        assert_eq!(adapter.health().state, NanoConnectionState::Disconnected);
    }

    #[test]
    fn discovery_reports_access_denied_for_a_matching_port() {
        let mut adapter = NanoAdapter::new();
        let error = adapter.connect_ports(|| Ok(vec![ch340_port()]), |_| {
            // serialport on Windows uses NoDevice for ERROR_ACCESS_DENIED.
            Err(serialport::Error::new(serialport::ErrorKind::NoDevice, "Access is denied."))
        }).unwrap_err();
        assert!(matches!(error, NanoError::PortOpenFailed(_)));
        assert_eq!(error.to_string(), "NANO_PORT_OPEN_FAILED: COM8: open failed: Access is denied.");
        assert_eq!(adapter.health().last_error.as_deref(), Some(error.to_string().as_str()));
        assert_eq!(adapter.health().state, NanoConnectionState::Disconnected);
    }

    #[test]
    fn discovery_preserves_a_rejected_controller_identity() {
        let state = Arc::new(Mutex::new(FakeState { wrong_device: true, ..FakeState::default() }));
        let mut adapter = NanoAdapter::new();
        let error = adapter.connect_ports(|| Ok(vec![ch340_port()]), |_| {
            Ok(Box::new(FakeTransport::new(state.clone())))
        }).unwrap_err();
        assert!(matches!(error, NanoError::HandshakeFailed(_)));
        assert_eq!(error.to_string(),
            "NANO_HANDSHAKE_FAILED: COM8: identity error: unexpected device OTHER_DEVICE; expected RTS9060_NANO");
        assert_eq!(adapter.health().state, NanoConnectionState::Disconnected);
        assert!(adapter.session.is_none());
    }

    #[test]
    fn fault_clear_home_requires_a_new_matched_heartbeat_without_waiting_for_idle_timer() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let mut worker = home_test_worker(state.clone());
        worker.heartbeat().unwrap();
        worker.clear_fault().unwrap();
        worker.rearm().unwrap();
        assert!(worker.home().unwrap().reference_valid);
        let events = &state.lock().unwrap().protocol_events;
        let clear = events.iter().position(|s| s.starts_with("TX CLEAR_FAULT ")).unwrap();
        let home = events.iter().position(|s| s.starts_with("TX HOME ")).unwrap();
        assert!(events[clear..home].iter().any(|s| s == "RX HBACK 2"));
    }

    #[test]
    fn home_never_sends_motion_without_fresh_hback_or_after_cancellation() {
        for cancelled in [false, true] {
            let state = Arc::new(Mutex::new(FakeState::default()));
            let mut worker = home_test_worker(state.clone());
            worker.heartbeat().unwrap();
            worker.clear_fault().unwrap();
            worker.rearm().unwrap();
            // A stale acknowledgement cannot satisfy the new heartbeat.
            state.lock().unwrap().queue.push_back("HBACK 1".into());
            state.lock().unwrap().drop_heartbeats = true;
            worker.operation_cancel = Some(Arc::new(AtomicBool::new(cancelled)));
            assert!(worker.home().is_err());
            assert!(!state.lock().unwrap().writes.iter().any(|s| s.starts_with("HOME ")));
        }
    }

    #[test]
    fn stop_and_cancellation_preempt_the_new_home_heartbeat_wait() {
        for cancel_only in [false, true] {
            let state = Arc::new(Mutex::new(FakeState::default()));
            let mut adapter = NanoAdapter::new();
            adapter.connect_transport_for_test("COM-TEST", Box::new(FakeTransport::new(state.clone()))).unwrap();
            adapter.rearm().unwrap();
            { let mut state = state.lock().unwrap(); state.drop_heartbeats = true; state.writes.clear(); }
            let adapter = Arc::new(adapter);
            let cancel = Arc::new(AtomicBool::new(false));
            let home_adapter = adapter.clone(); let home_cancel = cancel.clone();
            let home = thread::spawn(move || home_adapter.home_cancelled(home_cancel));
            let deadline = Instant::now() + Duration::from_secs(1);
            while !state.lock().unwrap().writes.iter().any(|s|s.starts_with("HEARTBEAT ")) && Instant::now()<deadline {thread::sleep(Duration::from_millis(1));}
            assert!(state.lock().unwrap().writes.iter().any(|s|s.starts_with("HEARTBEAT ")));
            if cancel_only {cancel.store(true, Ordering::SeqCst);} else {adapter.stop().unwrap();}
            assert!(matches!(home.join().unwrap(), Err(NanoError::Safety(_))));
            assert!(!state.lock().unwrap().writes.iter().any(|s|s.starts_with("HOME ")));
            drop(adapter);
        }
    }

    fn home_test_worker(state: Arc<Mutex<FakeState>>) -> Worker {
        let (_, receiver) = mpsc::channel();
        let (_, emergency_receiver) = mpsc::channel();
        Worker {
            confirmed_stop_lines: VecDeque::new(),
            epoch: Arc::new(AtomicU64::new(1)), operation_epoch: Some(1), operation_cancel: None,
            transport: Box::new(FakeTransport { state }), receiver, emergency_receiver,
            health: Arc::new(Mutex::new(NanoHealth::default())), closed: Arc::new(AtomicBool::new(false)),
            next_id: 1, heartbeat_sequence: 1,
            next_heartbeat: Instant::now() + Duration::from_secs(60),
        }
    }

    struct DelayedCommandTransport {
        lines: VecDeque<(Duration, String)>,
    }

    impl LineTransport for DelayedCommandTransport {
        fn write_line(&mut self, _line: &str) -> io::Result<()> { Ok(()) }
        fn read_line(&mut self, _timeout: Duration) -> io::Result<Option<String>> {
            let Some((delay, line)) = self.lines.pop_front() else { return Ok(None); };
            thread::sleep(delay);
            Ok(Some(line))
        }
    }

    #[test]
    fn command_rejects_a_terminal_received_after_its_deadline() {
        let mut worker = home_test_worker(Arc::new(Mutex::new(FakeState::default())));
        worker.transport = Box::new(DelayedCommandTransport { lines: VecDeque::from([
            (Duration::ZERO, "ACK 1 PING".into()),
            (Duration::from_millis(80), "PONG 1".into()),
        ]) });
        let result = worker.command_lines("PING", "", Duration::from_millis(40), |line, id| {
            line == format!("PONG {id}")
        });
        assert!(matches!(result, Err(NanoError::Timeout(_))), "{result:?}");
    }

    #[test]
    fn command_rejects_a_heartbeat_received_after_its_own_deadline() {
        let mut worker = home_test_worker(Arc::new(Mutex::new(FakeState::default())));
        worker.next_heartbeat = Instant::now();
        worker.transport = Box::new(DelayedCommandTransport { lines: VecDeque::from([
            (Duration::ZERO, "ACK 1 PING".into()),
            (HEARTBEAT_TIMEOUT + Duration::from_millis(30), "HBACK 1".into()),
            (Duration::ZERO, "PONG 1".into()),
        ]) });
        let result = worker.command_lines("PING", "", COMMAND_TIMEOUT, |line, id| {
            line == format!("PONG {id}")
        });
        assert!(matches!(result, Err(NanoError::Timeout(_))), "{result:?}");
        assert_eq!(worker.health.lock().unwrap().last_heartbeat_rtt_ms, None);
    }

    #[test]
    fn reference_restore_requires_advertised_capability_and_unchanged_counter() {
        for supported in [false, true] {
            let state = Arc::new(Mutex::new(FakeState {
                restore_supported: supported, position_pulses: -48_800, ..Default::default()
            }));
            let mut adapter = NanoAdapter::new();
            adapter.connect_transport_for_test("MEMORY-REFERENCE-ONLY", Box::new(FakeTransport::new(state.clone()))).unwrap();
            adapter.rearm().unwrap();
            let cancel = Arc::new(AtomicBool::new(false));
            let result = adapter.restore_reference_cancelled(-48_800, cancel);
            if supported {
                let status = result.unwrap();
                assert!(status.homed && status.reference_valid);
                assert_eq!(status.position_pulses, -48_800);
            } else {
                assert!(result.unwrap_err().to_string().contains("REFERENCE_RESTORE_UNSUPPORTED"));
            }
            adapter.disconnect();
            let state = state.lock().unwrap();
            assert!(!state.writes.iter().any(|line| line.starts_with("HOME ") || line.starts_with("MOVE_")));
            assert_eq!(state.writes.iter().filter(|line| line.starts_with("RESTORE_REFERENCE ")).count(), usize::from(supported));
        }
        let state = Arc::new(Mutex::new(FakeState {
            restore_supported: true, position_pulses: -48_800, ..Default::default()
        }));
        let mut adapter = NanoAdapter::new();
        adapter.connect_transport_for_test("MEMORY-REFERENCE-ONLY", Box::new(FakeTransport::new(state.clone()))).unwrap();
        adapter.rearm().unwrap();
        assert!(adapter.restore_reference_cancelled(-48_799, Arc::new(AtomicBool::new(false)))
            .unwrap_err().to_string().contains("REFERENCE_RESTORE_POSITION_CHANGED"));
        assert!(!state.lock().unwrap().writes.iter().any(|line| line.starts_with("RESTORE_REFERENCE ")));
    }

    #[test]
    fn rearm_home_status_and_stop_are_verified() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let transport = FakeTransport::new(state.clone());
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap();
        assert!(!adapter.status().unwrap().rearmed);
        assert!(adapter.rearm().unwrap().rearmed);
        let homed = adapter.home().unwrap();
        assert!(homed.homed && homed.reference_valid && homed.rearmed);
        adapter.set_xray_warning(true).unwrap();
        adapter.set_xray_warning(false).unwrap();
        adapter.stop().unwrap();
        assert!(adapter.health().status.is_none());
        adapter.disconnect();
        let writes = &state.lock().unwrap().writes;
        assert!(writes.iter().any(|line| line.starts_with("REARM ")));
        assert!(writes.iter().any(|line| line.starts_with("HOME ")));
        assert!(writes
            .iter()
            .any(|line| line.starts_with("XRAY_WARNING ") && line.ends_with(" ON")));
        assert!(writes
            .iter()
            .any(|line| line.starts_with("XRAY_WARNING ") && line.ends_with(" OFF")));
        assert!(writes.iter().any(|line| line.starts_with("STOP ")));
    }

    #[test]
    fn home_terminal_response_is_not_lost_when_interleaved_with_heartbeat() {
        let state = Arc::new(Mutex::new(FakeState {
            delay_home_until_heartbeat: true,
            ..FakeState::default()
        }));
        let transport = FakeTransport::new(state.clone());
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap();
        adapter.rearm().unwrap();
        thread::sleep(HEARTBEAT_INTERVAL + Duration::from_millis(50));
        let status = adapter.home().unwrap();
        assert!(status.homed && status.reference_valid && status.rearmed);
        let heartbeat_was_sent = state
            .lock()
            .unwrap()
            .writes
            .iter()
            .any(|line| line.starts_with("HEARTBEAT "));
        assert!(heartbeat_was_sent);
        adapter.disconnect();
    }

    #[test]
    fn heartbeat_loss_is_tolerated_and_the_link_recovers() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let transport = FakeTransport::new(state.clone());
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap();
        adapter.status().unwrap();
        state.lock().unwrap().drop_heartbeats = true;
        let deadline = Instant::now() + Duration::from_secs(3);
        while Instant::now() < deadline {
            let mentions_hback = adapter
                .health()
                .last_error
                .as_deref()
                .is_some_and(|error| error.contains("HBACK"));
            if mentions_hback {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let health = adapter.health();
        // A lost HBACK is recorded but no longer kills the session.
        assert_eq!(health.state, NanoConnectionState::Connected);
        assert!(health.last_error.unwrap().contains("HBACK"));
        state.lock().unwrap().drop_heartbeats = false;
        adapter.status().unwrap();
        assert_eq!(adapter.health().state, NanoConnectionState::Connected);
        adapter.disconnect();
    }

    #[test]
    fn a_rejected_command_keeps_the_session_alive_for_recovery() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let transport = FakeTransport::new(state.clone());
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap();
        // Device rejects CAPTURE_DONE outside CAPTURE_HOLD: the error is
        // returned to the caller but the session must survive.
        let error = adapter.capture_done(4_242).unwrap_err();
        assert!(matches!(
            error,
            NanoError::Safety(_) | NanoError::Protocol(_)
        ));
        assert_eq!(adapter.health().state, NanoConnectionState::Connected);
        // Full recovery path still works on the same session.
        adapter.rearm().unwrap();
        adapter.home().unwrap();
        let ticket = adapter.move_abs(-72_000).unwrap();
        adapter.capture_done(ticket.command_id).unwrap();
        adapter.disconnect();
    }

    #[test]
    fn disconnect_and_drop_stop_without_clearing_warning() {
        for explicit_disconnect in [true, false] {
            let state = Arc::new(Mutex::new(FakeState::default()));
            let mut adapter = NanoAdapter::new();
            adapter
                .connect_transport_for_test("COM-TEST", Box::new(FakeTransport::new(state.clone())))
                .unwrap();
            adapter.set_xray_warning(true).unwrap();
            state.lock().unwrap().writes.clear();
            if explicit_disconnect {
                adapter.disconnect();
                assert_eq!(adapter.health().state, NanoConnectionState::Disconnected);
            }
            drop(adapter);

            let writes = &state.lock().unwrap().writes;
            assert_eq!(writes.iter().filter(|line| line.starts_with("STOP ")).count(), 1, "{writes:?}");
            assert_eq!(
                writes.iter().filter(|line| line.starts_with("XRAY_WARNING ") && line.ends_with(" OFF")).count(),
                0,
                "{writes:?}"
            );
        }
    }

    #[test]
    fn move_and_capture_done_preserve_the_firmware_transaction_id() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let transport = FakeTransport::new(state.clone());
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap();
        adapter.rearm().unwrap();
        adapter.home().unwrap();
        let ticket = adapter.move_abs(-3_000).unwrap();
        assert_eq!(ticket.position_pulses, -800);
        let released = adapter.capture_done(ticket.command_id).unwrap();
        assert_eq!(released.state, "IDLE");
        let writes = state.lock().unwrap().writes.clone();
        assert!(writes
            .iter()
            .any(|line| line == &format!("CAPTURE_DONE {}", ticket.command_id)));
        adapter.disconnect();
    }

    #[test]
    fn emergency_stop_preempts_a_pending_move() {
        let state = Arc::new(Mutex::new(FakeState {
            hold_move: true,
            ..FakeState::default()
        }));
        let transport = FakeTransport::new(state.clone());
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("COM-TEST", Box::new(transport))
            .unwrap();
        adapter.rearm().unwrap();
        adapter.home().unwrap();
        let adapter = Arc::new(adapter);
        let moving = adapter.clone();
        let worker = thread::spawn(move || moving.move_abs(-90_000));
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline
            && !state
                .lock()
                .unwrap()
                .writes
                .iter()
                .any(|line| line.starts_with("MOVE_ABS "))
        {
            thread::sleep(Duration::from_millis(1));
        }
        adapter.stop().unwrap();
        assert!(matches!(worker.join().unwrap(), Err(NanoError::Safety(_))));
        drop(adapter);
    }

    #[test]
    fn stop_invalidates_queued_home_rearm_and_motion_admission() {
        let state=Arc::new(Mutex::new(FakeState{hold_move:true,..FakeState::default()}));
        let adapter=Arc::new(connected_homed_fake(state.clone()));
        let plan=planner::plan_relative(&adapter.status().unwrap(),90_000).unwrap();
        let cancel=Arc::new(AtomicBool::new(false));
        let moving=adapter.clone();let moving_cancel=cancel.clone();
        let worker=thread::spawn(move||moving.execute_plan_cancelled(&plan,moving_cancel));
        let deadline=Instant::now()+Duration::from_secs(1);
        while !state.lock().unwrap().writes.iter().any(|line|line.starts_with("MOVE_REL ")) && Instant::now()<deadline {thread::sleep(Duration::from_millis(1));}
        let session=adapter.session().unwrap();let epoch=session.epoch.load(Ordering::SeqCst);
        let (rearm_tx,rearm_rx)=mpsc::channel();let(home_tx,home_rx)=mpsc::channel();
        session.sender.send(WorkerCommand::Guarded(Box::new(WorkerCommand::Rearm(rearm_tx)),epoch,cancel.clone())).unwrap();
        session.sender.send(WorkerCommand::Guarded(Box::new(WorkerCommand::Home(home_tx)),epoch,cancel.clone())).unwrap();
        cancel.store(true,Ordering::SeqCst);adapter.stop().unwrap();
        assert!(worker.join().unwrap().is_err());
        assert!(rearm_rx.recv_timeout(Duration::from_secs(1)).unwrap().is_err());
        assert!(home_rx.recv_timeout(Duration::from_secs(1)).unwrap().is_err());
        let writes=state.lock().unwrap().writes.clone();let stopped=writes.iter().position(|line|line.starts_with("STOP ")).unwrap();
        assert!(writes[stopped+1..].iter().all(|line|!line.starts_with("REARM ")&&!line.starts_with("HOME ")&&!line.starts_with("MOVE_")),"old queued commands must not revive after STOP");
    }

    fn connected_homed_fake(state: Arc<Mutex<FakeState>>) -> NanoAdapter {
        let mut adapter = NanoAdapter::new();
        adapter
            .connect_transport_for_test("OFFLINE", Box::new(FakeTransport::new(state)))
            .unwrap();
        adapter.rearm().unwrap();
        adapter.home().unwrap();
        adapter
    }
    pub(crate) fn test_homed_nano()->Arc<NanoAdapter>{Arc::new(connected_homed_fake(Arc::new(Mutex::new(FakeState::default()))))}
    pub(crate) fn test_card_homed_nano()->Arc<NanoAdapter>{Arc::new(connected_homed_fake(Arc::new(Mutex::new(FakeState{card_firmware:true,..Default::default()}))))}
    pub(crate) fn test_stopped_reference_nano(position:i64)->Arc<NanoAdapter>{
        let state=Arc::new(Mutex::new(FakeState{position_pulses:position,restore_supported:true,..Default::default()}));
        let mut nano=NanoAdapter::new();
        nano.connect_transport_for_test("MEMORY-STOPPED-REFERENCE",Box::new(FakeTransport::new(state))).unwrap();
        Arc::new(nano)
    }
    pub(crate) fn test_delayed_stop_nano()->(Arc<NanoAdapter>,Arc<Mutex<Vec<String>>>) {
        test_delayed_stop_nano_with_warning_confirmation(|| {})
    }

    pub(crate) fn test_delayed_stop_nano_with_warning_confirmation(
        on_warning_confirmed: impl Fn() + Send + 'static,
    ) -> (Arc<NanoAdapter>, Arc<Mutex<Vec<String>>>) {
        struct Recorder<F> {inner:FakeTransport,events:Arc<Mutex<Vec<String>>>,on_warning_confirmed:F}
        impl<F: Fn() + Send> LineTransport for Recorder<F>{
            fn write_line(&mut self,line:&str)->io::Result<()>{
                self.events.lock().unwrap().push(format!("TX {line}"));
                if line.starts_with("STOP ") { thread::sleep(Duration::from_millis(40)); }
                self.inner.write_line(line)
            }
            fn read_line(&mut self, timeout: Duration) -> io::Result<Option<String>> {
                let line = self.inner.read_line(timeout)?;
                if let Some(line) = line.as_ref() {
                    self.events.lock().unwrap().push(format!("RX {line}"));
                    if line.starts_with("OK ") && line.ends_with(" XRAY_WARNING=ON") {
                        (self.on_warning_confirmed)();
                    }
                }
                Ok(line)
            }
        }
        let state=Arc::new(Mutex::new(FakeState{warning_response_delay:Duration::from_millis(120),..Default::default()}));
        let events=Arc::new(Mutex::new(Vec::new()));let mut adapter=NanoAdapter::new();
        adapter.connect_transport_for_test("MEMORY-DELAYED-STOP",Box::new(Recorder{inner:FakeTransport::new(state),events:events.clone(),on_warning_confirmed})).unwrap();
        (Arc::new(adapter),events)
    }

    #[test]
    fn confirmed_host_stop_duplicates_cannot_fault_subsequent_warning_commands(){
        let state=Arc::new(Mutex::new(FakeState{replay_stop_on_warning:true,..Default::default()}));
        let mut adapter=NanoAdapter::new();adapter.connect_transport_for_test("MEMORY-STOP-WARNING",Box::new(FakeTransport::new(state.clone()))).unwrap();
        // No REARM/HOME/MOVE: this is the same stopped session as the hardware trace.
        adapter.stop().unwrap();adapter.stop().unwrap();
        adapter.set_xray_warning(true).unwrap();adapter.set_xray_warning(false).unwrap();
        let status=adapter.status().unwrap();assert!(!status.homed);assert!(!status.reference_valid);assert!(!status.rearmed);
        assert_eq!(adapter.health().state,NanoConnectionState::Connected);
        assert!(!state.lock().unwrap().writes.iter().any(|line|line.starts_with("HOME ")||line.starts_with("MOVE_")));
        adapter.disconnect();
    }

    #[test]
    fn uncorrelated_stop_notification_still_fails_closed() {
        for line in [
            "STOPPED 999 POSITION_UNKNOWN reason=HOST_STOP",
            "STOPPED 0 POSITION_UNKNOWN reason=BUTTON_STOP",
            "BUTTON_STOP",
        ] {
            let state = Arc::new(Mutex::new(FakeState::default()));
            let mut adapter = NanoAdapter::new();
            adapter.connect_transport_for_test(
                "MEMORY-UNKNOWN-STOP",
                Box::new(FakeTransport::new(state.clone())),
            ).unwrap();
            state.lock().unwrap().queue.push_back(line.into());
            assert!(adapter.set_xray_warning(false).is_err(), "{line}");
            assert_eq!(adapter.health().state, NanoConnectionState::Fault, "{line}");
        }
    }

    fn status_reads(state: &Arc<Mutex<FakeState>>) -> usize {
        state
            .lock()
            .unwrap()
            .writes
            .iter()
            .filter(|line| line.starts_with("STATUS "))
            .count()
    }

    /// One ordinary move reads exactly two STATUS frames: the pre-plan source
    /// freshness check and the single post-`READY_TO_CAPTURE` CAPTURE_HOLD
    /// qualification. The qualified evidence is returned upward, so the
    /// coordinator can verify the plan/ticket and the nominal view angle without
    /// a third read, and the returned position proof still satisfies the
    /// independent verifier.
    #[test]
    fn execute_plan_qualifies_the_capture_hold_with_one_returned_status() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let mut adapter = connected_homed_fake(state.clone());
        let plan = planner::plan_projection(&adapter.status().unwrap(), -90000).unwrap();
        let before = status_reads(&state);
        let outcome = adapter.execute_plan(&plan).unwrap();
        let during = status_reads(&state) - before;
        assert_eq!(
            during, 2,
            "a move must read one source STATUS and one post-READY CAPTURE_HOLD STATUS, saw {during}"
        );
        assert_eq!(outcome.ready_status.state, "CAPTURE_HOLD");
        assert_eq!(outcome.ready_status.capture_id, outcome.ticket.command_id);
        assert_eq!(outcome.ready_status.position_pulses, plan.target_pulses);
        assert_eq!(
            outcome.ready_status.target_pulses,
            outcome.ready_status.position_pulses
        );
        // The one returned copy is the complete position evidence; no extra
        // STATUS read is needed to keep the nominal-view proof.
        planner::verify_plan_capture_hold(&plan, &outcome.ticket, &outcome.ready_status).unwrap();
        assert_eq!(
            planner::confirmed_phase_mdeg(outcome.ready_status.position_pulses),
            plan.quantized_phase_mdeg,
            "the returned evidence still carries this view's planned phase"
        );
        adapter.capture_done(outcome.ticket.command_id).unwrap();
        adapter.disconnect();
    }

    #[test]
    fn relative_full_circle_and_phase_wrap_use_the_actual_serial_worker() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let mut adapter = connected_homed_fake(state.clone());
        let first = planner::plan_relative(&adapter.status().unwrap(), 342000).unwrap();
        let outcome = adapter.execute_plan(&first).unwrap();
        // The single STATUS returned with the move already carries the position
        // evidence the independent verifier needs; no extra read is required.
        planner::verify_plan_capture_hold(&first, &outcome.ticket, &outcome.ready_status)
            .unwrap();
        planner::verify_plan_released(
            &first,
            &adapter.capture_done(outcome.ticket.command_id).unwrap(),
        )
        .unwrap();
        let wrap = planner::plan_to_phase(&adapter.status().unwrap(), 18000).unwrap();
        let outcome = adapter.execute_plan(&wrap).unwrap();
        assert_eq!(outcome.ticket.position_pulses, -100800);
        planner::verify_plan_released(
            &wrap,
            &adapter.capture_done(outcome.ticket.command_id).unwrap(),
        )
        .unwrap();
        let circle = planner::plan_relative(&adapter.status().unwrap(), 360000).unwrap();
        let outcome = adapter.execute_plan(&circle).unwrap();
        assert_eq!(outcome.ticket.position_pulses, -196800);
        adapter.capture_done(outcome.ticket.command_id).unwrap();
        adapter.disconnect();
        assert!(state
            .lock()
            .unwrap()
            .writes
            .iter()
            .any(|line| line.starts_with("MOVE_REL ") && line.ends_with(" -360000")));
    }

    #[test]
    fn two_scan_sequences_preserve_unwrapped_position_and_release_every_ticket() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let mut adapter = connected_homed_fake(state.clone());
        for round in 0..2 {
            for angle in [0, -72000, -144000, -216000, -288000] {
                let plan = planner::plan_projection(&adapter.status().unwrap(), angle).unwrap();
                let outcome = adapter.execute_plan(&plan).unwrap();
                let ticket = outcome.ticket;
                planner::verify_plan_capture_hold(&plan, &ticket, &outcome.ready_status).unwrap();
                assert_eq!(
                    ticket.position_pulses,
                    -(round * 96000) + i64::from(angle) * 96000 / 360000
                );
                assert!(adapter
                    .capture_done(ticket.command_id.wrapping_add(1000))
                    .is_err());
                planner::verify_plan_released(
                    &plan,
                    &adapter.capture_done(ticket.command_id).unwrap(),
                )
                .unwrap();
            }
        }
        assert_eq!(adapter.status().unwrap().position_pulses, -172800);
        adapter.disconnect();
        let writes = &state.lock().unwrap().writes;
        assert_eq!(
            writes
                .iter()
                .filter(|line| line.starts_with("HOME "))
                .count(),
            1
        );
        assert_eq!(
            writes
                .iter()
                .filter(|line| line.starts_with("MOVE_REL "))
                .count(),
            10
        );
        assert_eq!(
            writes
                .iter()
                .filter(|line| line.starts_with("CAPTURE_DONE "))
                .count(),
            10
        );
    }

    #[test]
    fn adapter_rejects_reverse_scale_mismatch_stale_plan_and_bad_arrival() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let mut adapter = connected_homed_fake(state.clone());
        assert!(adapter.move_rel(90000).is_err());
        assert!(adapter.move_abs(90000).is_err());
        assert!(adapter.move_rel(-360001).is_err());
        let stale = planner::plan_relative(&adapter.status().unwrap(), 90000).unwrap();
        let ticket = adapter.move_rel(-10000).unwrap();
        adapter.capture_done(ticket.command_id).unwrap();
        assert!(adapter.execute_plan(&stale).is_err());
        assert!(adapter.move_abs(0).is_err());
        state.lock().unwrap().wrong_pulse_scale = true;
        assert!(adapter.move_rel(-10000).is_err());
        state.lock().unwrap().wrong_pulse_scale = false;
        state.lock().unwrap().arrival_offset = 1;
        assert!(adapter.move_rel(-10000).is_err());
        adapter.disconnect();
        let writes = &state.lock().unwrap().writes;
        assert!(!writes
            .iter()
            .any(|line| line.starts_with("MOVE_REL ") && line.ends_with(" 90000")));
        assert!(!writes.iter().any(|line| line.starts_with("MOVE_ABS ")));
    }

    #[test]
    fn emergency_stop_preempts_idle_missing_heartbeat_wait() {
        let state = Arc::new(Mutex::new(FakeState::default()));
        let mut adapter = connected_homed_fake(state.clone());
        let baseline = state.lock().unwrap().writes.len();
        state.lock().unwrap().drop_heartbeats = true;
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline
            && !state.lock().unwrap().writes[baseline..]
                .iter()
                .any(|line| line.starts_with("HEARTBEAT "))
        {
            thread::sleep(Duration::from_millis(1));
        }
        assert!(state.lock().unwrap().writes[baseline..]
            .iter()
            .any(|line| line.starts_with("HEARTBEAT ")));
        let started = Instant::now();
        adapter.stop().unwrap();
        assert!(
            started.elapsed() < Duration::from_millis(250),
            "priority STOP waited for the full heartbeat deadline"
        );
        state.lock().unwrap().drop_heartbeats = false;
        assert!(!adapter.status().unwrap().reference_valid);
        adapter.disconnect();
    }
}
