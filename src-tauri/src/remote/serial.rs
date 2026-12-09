//! Physical, USB, virtual, and Bluetooth SPP serial port enumeration with rich OS hardware
//! metadata (Windows SetupAPI + BTHPORT Bluetooth name/direction resolution, USB-UART chipset
//! identification, natural port sorting) and single-shot serial command execution.

use super::CommandOutputResult;
use serde::{Deserialize, Serialize};
#[cfg(target_os = "windows")]
use std::collections::HashMap;
use std::io::{Read, Write};
use std::time::{Duration, Instant};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SerialPortDetail {
    pub port_name: String,
    /// `"usb"` | `"bluetooth"` | `"pci"` | `"virtual"` | `"serial"`
    pub port_type: String,
    pub description: String,
    pub vid: Option<u16>,
    pub pid: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manufacturer: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bluetooth_device: Option<String>,
    /// `"outgoing"` (connects to remote BT device) or `"incoming"` (local listening SPP port)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bluetooth_direction: Option<String>,
    /// Colon-separated 48-bit Bluetooth MAC address (e.g. `"68:59:32:4D:BB:7A"`)
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bluetooth_address: Option<String>,
}

/// Identifies widely used USB-to-UART / Console bridge chipsets from USB VID:PID so generic
/// OS labels like `"USB Serial Port"` or `"USB Serial Device"` display clear hardware names.
pub fn lookup_usb_uart_chip(vid: u16, pid: u16) -> Option<&'static str> {
    match (vid, pid) {
        // FTDI
        (0x0403, 0x6001) => Some("FTDI FT232R USB UART"),
        (0x0403, 0x6010) => Some("FTDI FT2232 Dual USB UART"),
        (0x0403, 0x6011) => Some("FTDI FT4232 Quad USB UART"),
        (0x0403, 0x6014) => Some("FTDI FT232H USB UART"),
        (0x0403, 0x6015) => Some("FTDI FT231X USB UART"),
        // WCH (QinHeng)
        (0x1A86, 0x7523) => Some("WCH CH340 USB UART"),
        (0x1A86, 0x5523) => Some("WCH CH341 USB UART"),
        (0x1A86, 0x55D4) => Some("WCH CH9102 USB UART"),
        (0x1A86, 0x55D3) => Some("WCH CH343 USB UART"),
        (0x1A86, 0x55D5) => Some("WCH CH344 Quad USB UART"),
        // Silicon Labs CP210x
        (0x10C4, 0xEA60) => Some("Silicon Labs CP210x USB UART"),
        (0x10C4, 0xEA70) => Some("Silicon Labs CP2105 Dual USB UART"),
        (0x10C4, 0xEA71) => Some("Silicon Labs CP2108 Quad USB UART"),
        // Prolific PL2303
        (0x067B, 0x2303) | (0x067B, 0x23A3) | (0x067B, 0x23C3) | (0x067B, 0x23D3) => {
            Some("Prolific PL2303 USB Serial")
        }
        // Espressif / Microcontrollers / Debuggers
        (0x303A, 0x1001) => Some("Espressif USB JTAG/Serial"),
        (0x0483, 0x5740) => Some("STMicroelectronics Virtual COM"),
        (0x0483, 0x374B) | (0x0483, 0x374E) | (0x0483, 0x374F) => Some("ST-Link Virtual COM"),
        (0x2E8A, 0x000A) | (0x2E8A, 0x0005) => Some("Raspberry Pi Pico Serial"),
        (0x2341, _) => Some("Arduino USB Serial"),
        (0x04D8, 0x00DF) => Some("Microchip MCP2200 USB UART"),
        (0x04D8, 0x00DD) => Some("Microchip MCP2221 USB UART"),
        (0x05A6, _) | (0x04B3, _) => Some("Cisco / Server USB Console"),
        _ => None,
    }
}

/// Formats a 12-character hex Bluetooth MAC address into canonical `AA:BB:CC:DD:EE:FF`.
pub fn format_bluetooth_mac(hex12: &str) -> Option<String> {
    let clean: String = hex12
        .chars()
        .filter(|c| c.is_ascii_hexdigit())
        .map(|c| c.to_ascii_uppercase())
        .collect();
    if clean.len() != 12 {
        return None;
    }
    Some(format!(
        "{}:{}:{}:{}:{}:{}",
        &clean[0..2],
        &clean[2..4],
        &clean[4..6],
        &clean[6..8],
        &clean[8..10],
        &clean[10..12]
    ))
}

/// Parses a Windows `BTHENUM\...` PnP device instance ID into `(remote_mac_hex12, direction)`.
///
/// Windows represents Bluetooth SPP COM ports as:
/// - Outgoing (connects to paired device): `BTHENUM\{00001101-...}_VID&...\7&...&6859324DBB7A_C00000000`
/// - Incoming (local listening server):    `BTHENUM\{00001101-...}_LOCALMFG&0000\7&...&000000000000_00000004`
pub fn parse_bthenum_instance_id(instance_id: &str) -> Option<(Option<String>, &'static str)> {
    let upper = instance_id.trim().to_ascii_uppercase();
    if !upper.starts_with("BTHENUM\\") && !upper.contains("\\BTHENUM\\") {
        return None;
    }
    let tail = upper.rsplit('\\').next().unwrap_or("");
    for token in tail.split('&') {
        let candidate = token.split('_').next().unwrap_or("");
        if candidate.len() == 12 && candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
            if candidate == "000000000000" {
                return Some((None, "incoming"));
            }
            return Some((Some(candidate.to_string()), "outgoing"));
        }
    }
    if upper.contains("LOCALMFG&0000") {
        return Some((None, "incoming"));
    }
    Some((None, "outgoing"))
}

/// Extracts USB `(vid, pid)` from Windows PnP instance IDs such as
/// `USB\VID_1A86&PID_7523\...` or `FTDIBUS\VID_0403+PID_6001+AG0JOMRDA\0000`.
pub fn parse_vid_pid_from_instance_id(instance_id: &str) -> (Option<u16>, Option<u16>) {
    let upper = instance_id.to_ascii_uppercase();
    let parse_hex4 = |marker: &str| -> Option<u16> {
        let idx = upper.find(marker)?;
        let rest = &upper[idx + marker.len()..];
        let hex: String = rest.chars().take(4).collect();
        if hex.len() == 4 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            u16::from_str_radix(&hex, 16).ok()
        } else {
            None
        }
    };
    (parse_hex4("VID_"), parse_hex4("PID_"))
}

/// Strips redundant trailing `(COMx)` / `（COMx）` suffixes from Windows Device Manager friendly names.
pub fn clean_windows_friendly_name(raw: &str, port_name: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let upper_port = port_name.trim().to_ascii_uppercase();
    for (open, close) in [('(', ')'), ('（', '）')] {
        let suffix = format!("{}{}{}", open, upper_port, close);
        if trimmed.to_ascii_uppercase().ends_with(&suffix) {
            let cut = trimmed.len().saturating_sub(suffix.len());
            if trimmed.is_char_boundary(cut) {
                return trimmed[..cut].trim().to_string();
            }
        }
    }
    trimmed.to_string()
}

fn is_generic_serial_label(label: &str) -> bool {
    let lower = label.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower == "usb serial port"
        || lower == "usb serial device"
        || lower == "standard serial port"
        || lower == "communications port"
        || lower == "serial port"
        || lower == "bluetooth spp"
        || lower.contains("standard serial over bluetooth")
        || lower.contains("蓝牙链接上的标准串行")
        || lower == "usb 串行设备"
        || lower == "usb 串行端口"
}

fn is_generic_manufacturer(mfg: &str) -> bool {
    let lower = mfg.trim().to_ascii_lowercase();
    lower.is_empty()
        || lower == "microsoft"
        || lower.contains("standard port types")
        || lower.contains("标准端口类型")
        || lower == "(standard system devices)"
        || lower == "unknown"
}

/// Natural ordering key for serial ports so `COM2` precedes `COM10`, `/dev/ttyUSB2` precedes
/// `/dev/ttyUSB10`, and on macOS `/dev/cu.*` precedes legacy `/dev/tty.*`.
pub fn natural_port_sort_key(port_name: &str) -> (u8, String, u32, String) {
    let trimmed = port_name.trim();
    let lower = trimmed.to_ascii_lowercase();
    let tier = if lower.starts_with("/dev/cu.") {
        0
    } else if lower.starts_with("/dev/tty.") {
        1
    } else {
        0
    };
    let digit_start = trimmed
        .char_indices()
        .rev()
        .take_while(|(_, c)| c.is_ascii_digit())
        .last()
        .map(|(idx, _)| idx);
    match digit_start {
        Some(idx) => {
            let prefix = trimmed[..idx].to_ascii_lowercase();
            let num = trimmed[idx..].parse::<u32>().unwrap_or(u32::MAX);
            (tier, prefix, num, lower)
        }
        None => (tier, lower.clone(), u32::MAX, lower),
    }
}

#[cfg(target_os = "windows")]
#[derive(Debug, Clone)]
struct WinComMeta {
    port_name: String,
    friendly_name: String,
    manufacturer: String,
    instance_id: String,
    bluetooth_device: Option<String>,
    bluetooth_direction: Option<String>,
    bluetooth_address: Option<String>,
    vid: Option<u16>,
    pid: Option<u16>,
    port_type: String,
}

#[cfg(target_os = "windows")]
mod win_serial_probe {
    use super::*;
    use std::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Guid {
        data1: u32,
        data2: u16,
        data3: u16,
        data4: [u8; 8],
    }

    #[repr(C)]
    struct SpDevinfoData {
        cb_size: u32,
        class_guid: Guid,
        dev_inst: u32,
        reserved: usize,
    }

    const GUID_DEVCLASS_PORTS: Guid = Guid {
        data1: 0x4D36_E978,
        data2: 0xE325,
        data3: 0x11CE,
        data4: [0xBF, 0xC1, 0x08, 0x00, 0x2B, 0xE1, 0x03, 0x18],
    };

    const DIGCF_PRESENT: u32 = 0x0000_0002;
    const DICS_FLAG_GLOBAL: u32 = 0x0000_0001;
    const DIREG_DEV: u32 = 0x0000_0001;
    const KEY_READ: u32 = 0x0002_0019;
    const SPDRP_DEVICEDESC: u32 = 0x0000_0000;
    const SPDRP_MFG: u32 = 0x0000_000B;
    const SPDRP_FRIENDLYNAME: u32 = 0x0000_000C;
    const REG_SZ: u32 = 1;
    const REG_BINARY: u32 = 3;
    const HKEY_LOCAL_MACHINE: *mut c_void = (0x8000_0002u32 as i32 as isize) as *mut c_void;
    const INVALID_HANDLE_VALUE: *mut c_void = (-1isize) as *mut c_void;

    #[link(name = "setupapi")]
    unsafe extern "system" {
        fn SetupDiGetClassDevsW(
            class_guid: *const Guid,
            enumerator: *const u16,
            hwnd_parent: *mut c_void,
            flags: u32,
        ) -> *mut c_void;
        fn SetupDiEnumDeviceInfo(
            device_info_set: *mut c_void,
            member_index: u32,
            device_info_data: *mut SpDevinfoData,
        ) -> i32;
        fn SetupDiGetDeviceRegistryPropertyW(
            device_info_set: *mut c_void,
            device_info_data: *const SpDevinfoData,
            property: u32,
            property_reg_data_type: *mut u32,
            property_buffer: *mut u8,
            property_buffer_size: u32,
            required_size: *mut u32,
        ) -> i32;
        fn SetupDiGetDeviceInstanceIdW(
            device_info_set: *mut c_void,
            device_info_data: *const SpDevinfoData,
            device_instance_id: *mut u16,
            device_instance_id_size: u32,
            required_size: *mut u32,
        ) -> i32;
        fn SetupDiOpenDevRegKey(
            device_info_set: *mut c_void,
            device_info_data: *const SpDevinfoData,
            scope: u32,
            hw_profile: u32,
            key_type: u32,
            sam_desired: u32,
        ) -> *mut c_void;
        fn SetupDiDestroyDeviceInfoList(device_info_set: *mut c_void) -> i32;
    }

    #[link(name = "advapi32")]
    unsafe extern "system" {
        fn RegOpenKeyExW(
            hkey: *mut c_void,
            sub_key: *const u16,
            options: u32,
            sam_desired: u32,
            phk_result: *mut *mut c_void,
        ) -> i32;
        fn RegQueryValueExW(
            hkey: *mut c_void,
            value_name: *const u16,
            reserved: *mut u32,
            reg_type: *mut u32,
            data: *mut u8,
            cb_data: *mut u32,
        ) -> i32;
        fn RegCloseKey(hkey: *mut c_void) -> i32;
    }

    fn to_wide_z(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn from_wide_buf(buf: &[u16]) -> String {
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        String::from_utf16_lossy(&buf[..len]).trim().to_string()
    }

    unsafe fn query_dev_string_prop(
        dev_info: *mut c_void,
        dev_data: &SpDevinfoData,
        prop: u32,
    ) -> String {
        let mut required: u32 = 0;
        let _ = unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                dev_info,
                dev_data,
                prop,
                ptr::null_mut(),
                ptr::null_mut(),
                0,
                &mut required,
            )
        };
        if required == 0 || required > 8192 {
            return String::new();
        }
        let mut bytes = vec![0u8; required as usize];
        let mut reg_type: u32 = 0;
        let ok = unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                dev_info,
                dev_data,
                prop,
                &mut reg_type,
                bytes.as_mut_ptr(),
                bytes.len() as u32,
                &mut required,
            )
        };
        if ok == 0 {
            return String::new();
        }
        let wide: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        from_wide_buf(&wide)
    }

    unsafe fn query_dev_instance_id(dev_info: *mut c_void, dev_data: &SpDevinfoData) -> String {
        let mut buf = vec![0u16; 512];
        let mut required: u32 = 0;
        let ok = unsafe {
            SetupDiGetDeviceInstanceIdW(
                dev_info,
                dev_data,
                buf.as_mut_ptr(),
                buf.len() as u32,
                &mut required,
            )
        };
        if ok == 0 {
            return String::new();
        }
        from_wide_buf(&buf)
    }

    unsafe fn query_dev_port_name(dev_info: *mut c_void, dev_data: &SpDevinfoData) -> Option<String> {
        let hkey = unsafe {
            SetupDiOpenDevRegKey(
                dev_info,
                dev_data,
                DICS_FLAG_GLOBAL,
                0,
                DIREG_DEV,
                KEY_READ,
            )
        };
        if hkey.is_null() || hkey == INVALID_HANDLE_VALUE {
            return None;
        }
        let val_name = to_wide_z("PortName");
        let mut reg_type: u32 = 0;
        let mut buf = vec![0u8; 256];
        let mut cb_data = buf.len() as u32;
        let rc = unsafe {
            RegQueryValueExW(
                hkey,
                val_name.as_ptr(),
                ptr::null_mut(),
                &mut reg_type,
                buf.as_mut_ptr(),
                &mut cb_data,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if rc != 0 || reg_type != REG_SZ || cb_data < 2 {
            return None;
        }
        let wide: Vec<u16> = buf[..cb_data as usize]
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        let port = from_wide_buf(&wide);
        if port.to_ascii_uppercase().starts_with("COM") {
            Some(port)
        } else {
            None
        }
    }

    /// Reads the paired Bluetooth device's human-readable name from Windows BTHPORT registry:
    /// `HKLM\SYSTEM\CurrentControlSet\Services\BTHPORT\Parameters\Devices\<mac_lower>\Name`.
    fn lookup_bthport_device_name(mac_hex12: &str) -> Option<String> {
        let subkey = to_wide_z(&format!(
            "SYSTEM\\CurrentControlSet\\Services\\BTHPORT\\Parameters\\Devices\\{}",
            mac_hex12.to_ascii_lowercase()
        ));
        let mut hkey: *mut c_void = ptr::null_mut();
        let rc = unsafe {
            RegOpenKeyExW(
                HKEY_LOCAL_MACHINE,
                subkey.as_ptr(),
                0,
                KEY_READ,
                &mut hkey,
            )
        };
        if rc != 0 || hkey.is_null() {
            return None;
        }
        let val_name = to_wide_z("Name");
        let mut reg_type: u32 = 0;
        let mut buf = vec![0u8; 512];
        let mut cb_data = buf.len() as u32;
        let qrc = unsafe {
            RegQueryValueExW(
                hkey,
                val_name.as_ptr(),
                ptr::null_mut(),
                &mut reg_type,
                buf.as_mut_ptr(),
                &mut cb_data,
            )
        };
        unsafe {
            RegCloseKey(hkey);
        }
        if qrc != 0 || cb_data == 0 {
            return None;
        }
        let slice = &buf[..cb_data as usize];
        let name = if reg_type == REG_BINARY {
            let end = slice.iter().position(|&b| b == 0).unwrap_or(slice.len());
            String::from_utf8_lossy(&slice[..end]).trim().to_string()
        } else if reg_type == REG_SZ {
            let wide: Vec<u16> = slice
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            from_wide_buf(&wide)
        } else {
            String::new()
        };
        if name.is_empty() { None } else { Some(name) }
    }

    pub(super) fn enumerate_windows_com_metadata() -> HashMap<String, WinComMeta> {
        let mut map = HashMap::new();
        let dev_info = unsafe {
            SetupDiGetClassDevsW(
                &GUID_DEVCLASS_PORTS,
                ptr::null(),
                ptr::null_mut(),
                DIGCF_PRESENT,
            )
        };
        if dev_info.is_null() || dev_info == INVALID_HANDLE_VALUE {
            return map;
        }

        let mut idx: u32 = 0;
        loop {
            let mut dev_data = SpDevinfoData {
                cb_size: std::mem::size_of::<SpDevinfoData>() as u32,
                class_guid: Guid {
                    data1: 0,
                    data2: 0,
                    data3: 0,
                    data4: [0; 8],
                },
                dev_inst: 0,
                reserved: 0,
            };
            let ok = unsafe { SetupDiEnumDeviceInfo(dev_info, idx, &mut dev_data) };
            if ok == 0 {
                break;
            }
            idx += 1;

            let Some(port_name) = (unsafe { query_dev_port_name(dev_info, &dev_data) }) else {
                continue;
            };
            let raw_friendly = unsafe { query_dev_string_prop(dev_info, &dev_data, SPDRP_FRIENDLYNAME) };
            let raw_desc = if raw_friendly.is_empty() {
                unsafe { query_dev_string_prop(dev_info, &dev_data, SPDRP_DEVICEDESC) }
            } else {
                raw_friendly
            };
            let friendly_name = clean_windows_friendly_name(&raw_desc, &port_name);
            let manufacturer = unsafe { query_dev_string_prop(dev_info, &dev_data, SPDRP_MFG) };
            let instance_id = unsafe { query_dev_instance_id(dev_info, &dev_data) };
            let upper_id = instance_id.to_ascii_uppercase();

            let (mut vid, mut pid) = parse_vid_pid_from_instance_id(&instance_id);
            let mut bluetooth_device = None;
            let mut bluetooth_direction = None;
            let mut bluetooth_address = None;

            let port_type = if let Some((mac_opt, dir)) = parse_bthenum_instance_id(&instance_id) {
                vid = None;
                pid = None;
                bluetooth_direction = Some(dir.to_string());
                if let Some(mac) = mac_opt {
                    bluetooth_address = format_bluetooth_mac(&mac);
                    bluetooth_device = lookup_bthport_device_name(&mac);
                }
                "bluetooth".to_string()
            } else if upper_id.starts_with("USB\\")
                || upper_id.starts_with("FTDIBUS\\")
                || (vid.is_some() && pid.is_some())
            {
                "usb".to_string()
            } else if upper_id.starts_with("ACPI\\") || upper_id.starts_with("PCI\\") {
                "pci".to_string()
            } else if upper_id.starts_with("ROOT\\")
                || upper_id.contains("COM0COM")
                || upper_id.contains("VSP")
                || upper_id.contains("CNCA")
                || upper_id.contains("CNCB")
            {
                "virtual".to_string()
            } else {
                "serial".to_string()
            };

            let key = port_name.to_ascii_uppercase();
            map.insert(
                key,
                WinComMeta {
                    port_name,
                    friendly_name,
                    manufacturer,
                    instance_id,
                    bluetooth_device,
                    bluetooth_direction,
                    bluetooth_address,
                    vid,
                    pid,
                    port_type,
                },
            );
        }

        unsafe {
            SetupDiDestroyDeviceInfoList(dev_info);
        }
        map
    }
}

/// Classifies Unix serial device paths (`/dev/rfcomm*`, `/dev/cu.Bluetooth-*`, `/dev/ttyUSB*`,
/// `/dev/ttyACM*`, `/dev/ttyS*`, `/dev/pts/*`) when the `serialport` crate returns `Unknown`.
pub fn classify_unix_port_fallback(port_name: &str) -> (&'static str, &'static str) {
    let lower = port_name.to_ascii_lowercase();
    if lower.contains("rfcomm") || lower.contains("bluetooth") || lower.contains("bth") {
        ("bluetooth", "Bluetooth SPP")
    } else if lower.contains("ttyusb") || lower.contains("ttyacm") || lower.contains("usbserial") || lower.contains("usbmodem") {
        ("usb", "USB UART")
    } else if lower.contains("/dev/pts/") || lower.contains("vcom") || lower.contains("pty") {
        ("virtual", "Virtual Serial Port")
    } else if lower.starts_with("/dev/ttys") {
        ("pci", "Hardware RS-232/PCI")
    } else {
        ("serial", "Standard Serial Port")
    }
}

/// Builds a concise, human-readable description for a USB serial port, preferring known chipset
/// names when the OS only reports generic labels like `"USB Serial Port"`.
fn build_usb_description(
    friendly: Option<&str>,
    manufacturer: Option<&str>,
    vid: Option<u16>,
    pid: Option<u16>,
) -> String {
    let chip = vid.and_then(|v| pid.and_then(|p| lookup_usb_uart_chip(v, p)));
    let clean_friendly = friendly.map(str::trim).filter(|s| !s.is_empty());
    let clean_mfg = manufacturer
        .map(str::trim)
        .filter(|s| !is_generic_manufacturer(s));

    let primary = match (clean_friendly, chip) {
        (Some(f), Some(c)) if is_generic_serial_label(f) => c.to_string(),
        (Some(f), _) => f.to_string(),
        (None, Some(c)) => c.to_string(),
        (None, None) => match (vid, pid) {
            (Some(v), Some(p)) => format!("USB UART ({:04X}:{:04X})", v, p),
            _ => "USB UART".to_string(),
        },
    };

    if let Some(mfg) = clean_mfg {
        if !primary.to_ascii_lowercase().contains(&mfg.to_ascii_lowercase()) {
            return format!("{} · {}", primary, mfg);
        }
    }
    primary
}

/// Dynamically enumerates available physical, USB, virtual, and Bluetooth SPP serial ports with
/// hardware metadata (including paired Bluetooth device names and Outgoing/Incoming direction).
pub fn get_available_serial_ports_detailed() -> Result<Vec<SerialPortDetail>, String> {
    #[cfg(target_os = "windows")]
    let mut win_meta_map = win_serial_probe::enumerate_windows_com_metadata();

    let raw_ports = serialport::available_ports().unwrap_or_default();
    let mut details: Vec<SerialPortDetail> = Vec::with_capacity(raw_ports.len());
    #[cfg(target_os = "windows")]
    let mut seen_keys: std::collections::HashSet<String> = std::collections::HashSet::new();

    for p in raw_ports {
        let port_name = p.port_name;
        #[cfg(target_os = "windows")]
        let port_key = port_name.to_ascii_uppercase();
        #[cfg(target_os = "windows")]
        seen_keys.insert(port_key.clone());

        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
        let (mut port_type, mut description, mut vid, mut pid, mut manufacturer) = match p.port_type {
            serialport::SerialPortType::UsbPort(info) => {
                let prod = info.product.filter(|s| !s.trim().is_empty());
                let mfg = info.manufacturer.filter(|s| !is_generic_manufacturer(s));
                let desc = build_usb_description(
                    prod.as_deref(),
                    mfg.as_deref(),
                    Some(info.vid),
                    Some(info.pid),
                );
                ("usb".to_string(), desc, Some(info.vid), Some(info.pid), mfg)
            }
            serialport::SerialPortType::BluetoothPort => {
                ("bluetooth".to_string(), "Bluetooth SPP".to_string(), None, None, None)
            }
            serialport::SerialPortType::PciPort => {
                ("pci".to_string(), "Hardware RS-232/PCI".to_string(), None, None, None)
            }
            serialport::SerialPortType::Unknown => {
                let (pt, desc) = classify_unix_port_fallback(&port_name);
                (pt.to_string(), desc.to_string(), None, None, None)
            }
        };

        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
        let mut bluetooth_device = None;
        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
        let mut bluetooth_direction = None;
        #[cfg_attr(not(target_os = "windows"), allow(unused_mut))]
        let mut bluetooth_address = None;

        #[cfg(target_os = "windows")]
        if let Some(meta) = win_meta_map.remove(&port_key) {
            if !meta.port_type.is_empty() && (port_type == "serial" || meta.port_type == "bluetooth") {
                port_type = meta.port_type.clone();
            }
            if vid.is_none() {
                vid = meta.vid;
            }
            if pid.is_none() {
                pid = meta.pid;
            }
            if manufacturer.is_none() && !is_generic_manufacturer(&meta.manufacturer) {
                manufacturer = Some(meta.manufacturer.clone());
            }
            bluetooth_device = meta.bluetooth_device.clone();
            bluetooth_direction = meta.bluetooth_direction.clone();
            bluetooth_address = meta.bluetooth_address.clone();

            match port_type.as_str() {
                "bluetooth" => {
                    description = match meta.bluetooth_device {
                        Some(ref dev) => format!("{} · Bluetooth SPP", dev),
                        None => "Bluetooth SPP".to_string(),
                    };
                }
                "usb" => {
                    let friendly = if meta.friendly_name.is_empty() {
                        None
                    } else {
                        Some(meta.friendly_name.as_str())
                    };
                    description = build_usb_description(
                        friendly,
                        manufacturer.as_deref(),
                        vid,
                        pid,
                    );
                }
                "pci" => {
                    description = if !meta.friendly_name.is_empty()
                        && !is_generic_serial_label(&meta.friendly_name)
                    {
                        format!("{} · RS-232", meta.friendly_name)
                    } else {
                        "Hardware RS-232/PCI".to_string()
                    };
                }
                "virtual" => {
                    description = if !meta.friendly_name.is_empty() {
                        meta.friendly_name.clone()
                    } else {
                        "Virtual Serial Port".to_string()
                    };
                }
                _ => {
                    if !meta.friendly_name.is_empty() && !is_generic_serial_label(&meta.friendly_name) {
                        description = meta.friendly_name.clone();
                    }
                }
            }
            let _ = &meta.instance_id;
        }

        details.push(SerialPortDetail {
            port_name,
            port_type,
            description,
            vid,
            pid,
            manufacturer,
            bluetooth_device,
            bluetooth_direction,
            bluetooth_address,
        });
    }

    // Include any active Windows Ports-class COM devices missed by `serialport::available_ports()`
    #[cfg(target_os = "windows")]
    for (key, meta) in win_meta_map {
        if seen_keys.contains(&key) {
            continue;
        }
        let mfg = if is_generic_manufacturer(&meta.manufacturer) {
            None
        } else {
            Some(meta.manufacturer.clone())
        };
        let description = match meta.port_type.as_str() {
            "bluetooth" => match meta.bluetooth_device {
                Some(ref dev) => format!("{} · Bluetooth SPP", dev),
                None => "Bluetooth SPP".to_string(),
            },
            "usb" => build_usb_description(
                if meta.friendly_name.is_empty() { None } else { Some(meta.friendly_name.as_str()) },
                mfg.as_deref(),
                meta.vid,
                meta.pid,
            ),
            "pci" => {
                if !meta.friendly_name.is_empty() && !is_generic_serial_label(&meta.friendly_name) {
                    format!("{} · RS-232", meta.friendly_name)
                } else {
                    "Hardware RS-232/PCI".to_string()
                }
            }
            "virtual" => {
                if !meta.friendly_name.is_empty() {
                    meta.friendly_name.clone()
                } else {
                    "Virtual Serial Port".to_string()
                }
            }
            _ => {
                if !meta.friendly_name.is_empty() {
                    meta.friendly_name.clone()
                } else {
                    "Standard Serial Port".to_string()
                }
            }
        };
        details.push(SerialPortDetail {
            port_name: meta.port_name,
            port_type: meta.port_type,
            description,
            vid: meta.vid,
            pid: meta.pid,
            manufacturer: mfg,
            bluetooth_device: meta.bluetooth_device,
            bluetooth_direction: meta.bluetooth_direction,
            bluetooth_address: meta.bluetooth_address,
        });
    }

    details.sort_by(|a, b| natural_port_sort_key(&a.port_name).cmp(&natural_port_sort_key(&b.port_name)));
    Ok(details)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_windows_bthenum_outgoing_and_incoming_ports() {
        let outgoing = r"BTHENUM\{00001101-0000-1000-8000-00805F9B34FB}_VID&000102B0_PID&0000\7&1A46A826&0&6859324DBB7A_C00000000";
        assert_eq!(
            parse_bthenum_instance_id(outgoing),
            Some((Some("6859324DBB7A".to_string()), "outgoing"))
        );
        assert_eq!(
            format_bluetooth_mac("6859324DBB7A").as_deref(),
            Some("68:59:32:4D:BB:7A")
        );

        let incoming = r"BTHENUM\{00001101-0000-1000-8000-00805F9B34FB}_LOCALMFG&0000\7&1A46A826&0&000000000000_00000004";
        assert_eq!(
            parse_bthenum_instance_id(incoming),
            Some((None, "incoming"))
        );

        assert_eq!(parse_bthenum_instance_id(r"FTDIBUS\VID_0403+PID_6001+AG0JOMRDA\0000"), None);
    }

    #[test]
    fn parses_usb_and_ftdibus_vid_pid_and_chipset() {
        assert_eq!(
            parse_vid_pid_from_instance_id(r"FTDIBUS\VID_0403+PID_6001+AG0JOMRDA\0000"),
            (Some(0x0403), Some(0x6001))
        );
        assert_eq!(
            parse_vid_pid_from_instance_id(r"USB\VID_1A86&PID_7523\6&12345&0&2"),
            (Some(0x1A86), Some(0x7523))
        );
        assert_eq!(lookup_usb_uart_chip(0x0403, 0x6001), Some("FTDI FT232R USB UART"));
        assert_eq!(lookup_usb_uart_chip(0x1A86, 0x7523), Some("WCH CH340 USB UART"));
        assert_eq!(
            build_usb_description(Some("USB Serial Port"), Some("FTDI"), Some(0x0403), Some(0x6001)),
            "FTDI FT232R USB UART"
        );
    }

    #[test]
    fn natural_sorting_and_friendly_name_cleanup_work() {
        let mut names = vec!["COM10", "COM2", "COM1", "COM9", "COM3"];
        names.sort_by_key(|n| natural_port_sort_key(n));
        assert_eq!(names, vec!["COM1", "COM2", "COM3", "COM9", "COM10"]);

        assert_eq!(
            clean_windows_friendly_name("USB Serial Port (COM3)", "COM3"),
            "USB Serial Port"
        );
        assert_eq!(
            clean_windows_friendly_name("蓝牙链接上的标准串行 (COM7)", "COM7"),
            "蓝牙链接上的标准串行"
        );
        assert_eq!(classify_unix_port_fallback("/dev/rfcomm0"), ("bluetooth", "Bluetooth SPP"));
    }

    #[test]
    fn detailed_serial_port_enumeration_succeeds_and_is_naturally_sorted() {
        let ports = get_available_serial_ports_detailed().expect("enumerate serial ports");
        for pair in ports.windows(2) {
            assert!(
                natural_port_sort_key(&pair[0].port_name)
                    <= natural_port_sort_key(&pair[1].port_name),
                "ports must be naturally sorted: {:?} > {:?}",
                pair[0].port_name,
                pair[1].port_name
            );
        }
    }
}
