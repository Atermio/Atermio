//! Physical and virtual serial port enumeration and single-shot serial command execution.

use super::CommandOutputResult;
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SerialPortDetail {
    pub port_name: String,
    pub port_type: String,
    pub description: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
}

/// Dynamically enumerates available physical and virtual serial ports with USB hardware metadata.
pub fn get_available_serial_ports_detailed() -> Result<Vec<SerialPortDetail>, String> {
    match serialport::available_ports() {
        Ok(ports) => {
            let mut details: Vec<SerialPortDetail> = ports
                .into_iter()
                .map(|p| {
                    let (port_type, description, vid, pid) = match p.port_type {
                        serialport::SerialPortType::UsbPort(info) => {
                            let mut parts = Vec::new();
                            if let Some(prod) = info.product.filter(|s| !s.trim().is_empty()) {
                                parts.push(prod.trim().to_string());
                            }
                            if let Some(mfg) = info.manufacturer.filter(|s| !s.trim().is_empty()) {
                                if !parts.iter().any(|existing| existing.contains(&mfg)) {
                                    parts.push(mfg.trim().to_string());
                                }
                            }
                            let desc = if parts.is_empty() {
                                format!("USB UART ({:04X}:{:04X})", info.vid, info.pid)
                            } else {
                                parts.join(" · ")
                            };
                            ("usb".to_string(), desc, Some(info.vid), Some(info.pid))
                        }
                        serialport::SerialPortType::BluetoothPort => {
                            ("bluetooth".to_string(), "Bluetooth SPP".to_string(), None, None)
                        }
                        serialport::SerialPortType::PciPort => {
                            ("pci".to_string(), "Hardware RS-232/PCI".to_string(), None, None)
                        }
                        serialport::SerialPortType::Unknown => {
                            ("serial".to_string(), "Standard Serial Port".to_string(), None, None)
                        }
                    };
                    SerialPortDetail {
                        port_name: p.port_name,
                        port_type,
                        description,
                        vid,
                        pid,
                    }
                })
                .collect();
            details.sort_by(|a, b| a.port_name.cmp(&b.port_name));
            Ok(details)
        }
        Err(e) => Err(format!("Failed to enumerate serial ports: {}", e)),
    }
}

/// Dynamically enumerates available physical and virtual serial ports.
pub fn get_available_serial_ports() -> Result<Vec<String>, String> {
    get_available_serial_ports_detailed().map(|list| list.into_iter().map(|p| p.port_name).collect())
}

/// Executes a serial command and collects response output.
pub fn run_serial_command(
    port_name: &str,
    baud_rate: u32,
    data_bits: u8,
    stop_bits: u8,
    parity: &str,
    flow_control: &str,
    command: &str,
    timeout_ms: u64,
) -> Result<CommandOutputResult, String> {
    let start = Instant::now();

    let d_bits = match data_bits {
        5 => serialport::DataBits::Five,
        6 => serialport::DataBits::Six,
        7 => serialport::DataBits::Seven,
        _ => serialport::DataBits::Eight,
    };

    let s_bits = match stop_bits {
        2 => serialport::StopBits::Two,
        _ => serialport::StopBits::One,
    };

    let p_bits = match parity.to_lowercase().as_str() {
        "even" => serialport::Parity::Even,
        "odd" => serialport::Parity::Odd,
        _ => serialport::Parity::None,
    };

    let f_ctrl = match flow_control.to_lowercase().as_str() {
        "software" | "xonxoff" | "xon/xoff" => serialport::FlowControl::Software,
        "hardware" | "rtscts" | "rts/cts" => serialport::FlowControl::Hardware,
        _ => serialport::FlowControl::None,
    };

    let mut port = serialport::new(port_name, baud_rate)
        .data_bits(d_bits)
        .stop_bits(s_bits)
        .parity(p_bits)
        .flow_control(f_ctrl)
        .timeout(Duration::from_millis(500))
        .open()
        .map_err(|e| format!("Failed to open serial port [{}] (baud rate: {}): {}", port_name, baud_rate, e))?;

    // Send command with normalized CRLF newline
    let normalized_cmd = command.replace("\r\n", "\n").replace('\r', "\n").replace('\n', "\r\n");
    let payload = format!("{}\r\n", normalized_cmd);
    port.write_all(payload.as_bytes())
        .map_err(|e| format!("Failed to write to serial port: {}", e))?;
    let _ = port.flush();

    // Loop reading serial output
    let mut output_bytes = Vec::new();
    let mut buf = [0u8; 1024];
    let max_wait = Duration::from_millis(timeout_ms.max(1000));
    let read_start = Instant::now();
    let mut last_data_time = Instant::now();

    while read_start.elapsed() < max_wait {
        match port.read(&mut buf) {
            Ok(n) if n > 0 => {
                output_bytes.extend_from_slice(&buf[..n]);
                last_data_time = Instant::now();
            }
            Ok(_) => {
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(ref e) if e.kind() == std::io::ErrorKind::TimedOut => {
                // Break if data arrived and no new bytes for 400ms
                if !output_bytes.is_empty() && last_data_time.elapsed() > Duration::from_millis(400) {
                    break;
                }
            }
            Err(e) => {
                if !output_bytes.is_empty() {
                    break;
                }
                return Err(format!("Serial port read error: {}", e));
            }
        }
    }

    let stdout = String::from_utf8_lossy(&output_bytes).to_string();
    let duration_ms = start.elapsed().as_millis() as u64;

    Ok(CommandOutputResult {
        stdout,
        stderr: String::new(),
        exit_code: 0,
        duration_ms,
        cwd: None,
        hostname: None,
    })
}
