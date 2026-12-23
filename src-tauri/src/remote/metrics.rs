//! Local & remote host system metrics collectors (CPU, memory, disk mounts, network throughput,
//! Windows IP Helper API counters, and persistent SSH metric monitor streams).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{BufRead, Read};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
#[cfg(target_os = "windows")]
use super::decode_local_output;
use super::{
    kill_pid_tree, prewarm_persistent_ssh_shell, spawn_ssh_child_for_session, RemoteSessionConfig,
    PERSISTENT_SSH_SHELLS,
};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct DiskMountInfo {
    pub filesystem: String,
    pub mount_point: String,
    pub used_gb: f32,
    pub total_gb: f32,
    pub percent: f32,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SystemMetrics {
    pub os_name: String,
    pub os_kernel: Option<String>,
    pub hostname: Option<String>,
    pub cpu_usage: f32,
    pub cpu_cores: usize,
    pub memory_used_mb: u64,
    pub memory_total_mb: u64,
    pub memory_percent: f32,
    pub disk_used_gb: f32,
    pub disk_total_gb: f32,
    pub disk_percent: f32,
    pub disks: Vec<DiskMountInfo>,
    pub uptime: String,
    pub ip: String,
    pub net_upload_speed: String,
    pub net_download_speed: String,
    pub welcome_banner: Option<String>,
}

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
#[derive(Clone)]
struct HostTrackedStats {
    last_rx_bytes: u64,
    last_tx_bytes: u64,
    last_cpu_idle: u64,
    last_cpu_total: u64,
    last_mem_used_mb: u64,
    last_cpu_usage: f32,
    last_net_up: String,
    last_net_down: String,
    last_time: Instant,
}

#[cfg(any(target_os = "windows", target_os = "linux", target_os = "macos"))]
static STATS_TRACKER: Mutex<Option<HashMap<String, HostTrackedStats>>> = Mutex::new(None);

#[cfg(any(target_os = "linux", target_os = "macos"))]
static LOCAL_DISK_CACHE: Mutex<Option<(Instant, f32, f32, f32, Vec<DiskMountInfo>)>> =
    Mutex::new(None);

/// Formats a duration in seconds into a concise human-readable uptime string (`2d 4h`, `3h 12m`, `18m`).
fn format_uptime_seconds(secs: f64) -> String {
    if !secs.is_finite() || secs < 0.0 {
        return "Running".to_string();
    }
    let total_secs = secs as u64;
    let days = total_secs / 86400;
    let hours = (total_secs % 86400) / 3600;
    let mins = (total_secs % 3600) / 60;
    if days > 0 {
        format!("{}d {}h", days, hours)
    } else if hours > 0 {
        format!("{}h {}m", hours, mins)
    } else {
        format!("{}m", mins)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn is_pseudo_fs_or_mount(fs: &str, mount: &str) -> bool {
    let fs_l = fs.to_ascii_lowercase();
    if fs_l.starts_with("map ")
        || matches!(
            fs_l.as_str(),
            "devfs"
                | "proc"
                | "sysfs"
                | "tmpfs"
                | "devtmpfs"
                | "overlay"
                | "squashfs"
                | "udev"
                | "cgroup"
                | "cgroup2"
                | "efivarfs"
                | "shm"
                | "none"
                | "fdesc"
                | "fusectl"
                | "debugfs"
                | "tracefs"
                | "securityfs"
                | "mqueue"
                | "hugetlbfs"
                | "pstore"
                | "bpf"
                | "binfmt_misc"
                | "configfs"
        )
    {
        return true;
    }
    matches!(mount, "/dev" | "/proc" | "/sys" | "/run" | "/dev/shm")
        || mount.starts_with("/proc/")
        || mount.starts_with("/sys/")
        || mount.starts_with("/run/")
        || mount.starts_with("/dev/")
        || mount.starts_with("/snap/")
        || mount.starts_with("/System/Volumes/VM")
        || mount.starts_with("/System/Volumes/Preboot")
        || mount.starts_with("/System/Volumes/Update")
        || mount.starts_with("/System/Volumes/xarts")
        || mount.starts_with("/System/Volumes/iSCPreboot")
        || mount.starts_with("/System/Volumes/Hardware")
        || mount.starts_with("/System/Volumes/FieldService")
        || mount.starts_with("/System/Volumes/Recovery")
        || mount.starts_with("/System/Volumes/BaseSystem")
        || mount.starts_with("/System/Volumes/Data/home")
}

/// Parses POSIX `df -lPk` output into `(summary_used_gb, summary_total_gb, summary_pct, disks)`.
/// Works identically across GNU/Linux and macOS/BSD (handles spaces in both filesystem and mount point).
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn parse_posix_df_pk_output(content: &str) -> (f32, f32, f32, Vec<DiskMountInfo>) {
    let mut raw_disks: Vec<(u64, u64, DiskMountInfo)> = Vec::new();
    for line in content.lines() {
        let trim = line.trim();
        if trim.is_empty() || trim.to_ascii_lowercase().starts_with("filesystem") {
            continue;
        }
        let parts: Vec<&str> = trim.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }
        // Locate the `blocks used avail pct%` numeric tuple so spaces in `Filesystem`
        // (e.g. `map auto_home`) and `Mounted on` (e.g. `/Volumes/My Drive`) are preserved.
        let mut tuple_idx = None;
        for idx in 1..=(parts.len().saturating_sub(5)) {
            let pct_ok = parts[idx + 3].ends_with('%')
                && parts[idx + 3][..parts[idx + 3].len() - 1]
                    .parse::<u32>()
                    .is_ok();
            if parts[idx].parse::<u64>().is_ok()
                && parts[idx + 1].parse::<u64>().is_ok()
                && parts[idx + 2].parse::<u64>().is_ok()
                && pct_ok
            {
                tuple_idx = Some(idx);
                break;
            }
        }
        let Some(idx) = tuple_idx else {
            continue;
        };
        let total_kb = parts[idx].parse::<u64>().unwrap_or(0);
        let used_kb = parts[idx + 1].parse::<u64>().unwrap_or(0);
        if total_kb == 0 {
            continue;
        }
        let fs = parts[..idx].join(" ");
        let mount = parts[idx + 4..].join(" ");
        if mount.is_empty() || is_pseudo_fs_or_mount(&fs, &mount) {
            continue;
        }
        let total_gb = ((total_kb as f64 / (1024.0 * 1024.0)) * 10.0).round() as f32 / 10.0;
        let used_gb = ((used_kb as f64 / (1024.0 * 1024.0)) * 10.0).round() as f32 / 10.0;
        if total_gb <= 0.0 {
            continue;
        }
        let pct = ((used_kb as f64 / total_kb as f64) * 1000.0).round() as f32 / 10.0;
        raw_disks.push((
            total_kb,
            used_kb,
            DiskMountInfo {
                filesystem: fs,
                mount_point: mount,
                used_gb,
                total_gb,
                percent: pct,
            },
        ));
    }

    // On macOS APFS (Catalina+), `/` is a read-only OS snapshot sharing the exact same container
    // capacity as `/System/Volumes/Data`. Prefer `/System/Volumes/Data` as the primary partition
    // and drop the duplicate snapshot entry when sizes match within 1%.
    let data_vol_total = raw_disks
        .iter()
        .find(|(_, _, d)| d.mount_point == "/System/Volumes/Data")
        .map(|(t, _, _)| *t);

    let disks: Vec<DiskMountInfo> = raw_disks
        .into_iter()
        .filter(|(t, _, d)| {
            if d.mount_point == "/" {
                if let Some(dt) = data_vol_total {
                    let diff = (*t as i128 - dt as i128).abs();
                    if dt > 0 && (diff as f64 / dt as f64) < 0.01 {
                        return false;
                    }
                }
            }
            true
        })
        .map(|(_, _, d)| d)
        .collect();

    if disks.is_empty() {
        return (0.0, 1.0, 0.0, disks);
    }

    let summary = disks
        .iter()
        .find(|d| d.mount_point == "/System/Volumes/Data")
        .or_else(|| disks.iter().find(|d| d.mount_point == "/"))
        .unwrap_or(&disks[0]);

    (summary.used_gb, summary.total_gb, summary.percent, disks)
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_proc_stat(content: &str) -> Option<(u64, u64)> {
    let line = content.lines().find(|l| l.starts_with("cpu "))?;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() < 5 {
        return None;
    }
    let user: u64 = parts[1].parse().unwrap_or(0);
    let nice: u64 = parts[2].parse().unwrap_or(0);
    let system: u64 = parts[3].parse().unwrap_or(0);
    let idle: u64 = parts[4].parse().unwrap_or(0);
    let iowait: u64 = parts.get(5).and_then(|s| s.parse().ok()).unwrap_or(0);
    let irq: u64 = parts.get(6).and_then(|s| s.parse().ok()).unwrap_or(0);
    let softirq: u64 = parts.get(7).and_then(|s| s.parse().ok()).unwrap_or(0);
    let steal: u64 = parts.get(8).and_then(|s| s.parse().ok()).unwrap_or(0);
    let idle_all = idle.saturating_add(iowait);
    let total = user
        .saturating_add(nice)
        .saturating_add(system)
        .saturating_add(idle)
        .saturating_add(iowait)
        .saturating_add(irq)
        .saturating_add(softirq)
        .saturating_add(steal);
    if total == 0 {
        None
    } else {
        Some((idle_all, total))
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_meminfo(content: &str) -> Option<(u64, u64)> {
    let mut mem_total_kb: u64 = 0;
    let mut mem_avail_kb: Option<u64> = None;
    let mut mem_free_kb: u64 = 0;
    let mut buffers_kb: u64 = 0;
    let mut cached_kb: u64 = 0;
    let mut sreclaim_kb: u64 = 0;

    for line in content.lines() {
        let mut it = line.split_whitespace();
        let Some(key) = it.next() else { continue };
        let Some(val_str) = it.next() else { continue };
        let Ok(val) = val_str.parse::<u64>() else { continue };
        match key {
            "MemTotal:" => mem_total_kb = val,
            "MemAvailable:" => mem_avail_kb = Some(val),
            "MemFree:" => mem_free_kb = val,
            "Buffers:" => buffers_kb = val,
            "Cached:" => cached_kb = val,
            "SReclaimable:" => sreclaim_kb = val,
            _ => {}
        }
    }
    if mem_total_kb == 0 {
        return None;
    }
    let avail_kb = mem_avail_kb.unwrap_or_else(|| {
        mem_free_kb
            .saturating_add(buffers_kb)
            .saturating_add(cached_kb)
            .saturating_add(sreclaim_kb)
    });
    let total_mb = (mem_total_kb / 1024).max(1);
    let used_mb = mem_total_kb.saturating_sub(avail_kb.min(mem_total_kb)) / 1024;
    Some((used_mb, total_mb))
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_net_dev(content: &str) -> (Option<u64>, Option<u64>) {
    let mut phys_rx: u64 = 0;
    let mut phys_tx: u64 = 0;
    let mut has_phys = false;
    let mut all_rx: u64 = 0;
    let mut all_tx: u64 = 0;
    let mut has_any = false;

    for line in content.lines().skip(2) {
        let Some((name_raw, rest)) = line.split_once(':') else {
            continue;
        };
        let iface = name_raw.trim();
        if iface.is_empty() || iface == "lo" {
            continue;
        }
        let fields: Vec<&str> = rest.split_whitespace().collect();
        if fields.len() < 9 {
            continue;
        }
        let Ok(rx) = fields[0].parse::<u64>() else { continue };
        let Ok(tx) = fields[8].parse::<u64>() else { continue };

        all_rx = all_rx.saturating_add(rx);
        all_tx = all_tx.saturating_add(tx);
        has_any = true;

        let is_virtual = iface.starts_with("docker")
            || iface.starts_with("veth")
            || iface.starts_with("br-")
            || iface.starts_with("virbr")
            || iface.starts_with("tun")
            || iface.starts_with("tap")
            || iface.starts_with("wg")
            || iface.starts_with("tailscale")
            || iface.starts_with("cni")
            || iface.starts_with("flannel")
            || iface.starts_with("cali")
            || iface.starts_with("kube-")
            || iface.starts_with("podman")
            || iface.starts_with("dummy");
        if !is_virtual {
            phys_rx = phys_rx.saturating_add(rx);
            phys_tx = phys_tx.saturating_add(tx);
            has_phys = true;
        }
    }

    if has_phys && (phys_rx > 0 || phys_tx > 0) {
        (Some(phys_rx), Some(phys_tx))
    } else if has_any {
        (Some(all_rx), Some(all_tx))
    } else {
        (None, None)
    }
}

#[cfg(any(target_os = "linux", test))]
fn parse_linux_os_release(content: &str) -> Option<String> {
    let mut fallback: Option<String> = None;
    for line in content.lines() {
        let trim = line.trim();
        if let Some(val) = trim.strip_prefix("PRETTY_NAME=") {
            let cleaned = val.trim().trim_matches('"').trim_matches('\'').trim();
            if !cleaned.is_empty() {
                return Some(cleaned.to_string());
            }
        } else if let Some(val) = trim.strip_prefix("NAME=") {
            let cleaned = val.trim().trim_matches('"').trim_matches('\'').trim();
            if !cleaned.is_empty() {
                fallback = Some(cleaned.to_string());
            }
        }
    }
    fallback
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_vm_stat(content: &str, total_bytes: u64) -> Option<(u64, u64)> {
    if total_bytes == 0 {
        return None;
    }
    let mut page_size: u64 = 4096;
    let mut active_pages: u64 = 0;
    let mut wired_pages: u64 = 0;
    let mut compressed_pages: u64 = 0;
    let mut saw_any = false;

    for line in content.lines() {
        let trim = line.trim();
        if let Some(pos) = trim.find("page size of ") {
            let rest = &trim[pos + "page size of ".len()..];
            if let Some(num_str) = rest.split_whitespace().next() {
                if let Ok(ps) = num_str.parse::<u64>() {
                    if ps > 0 {
                        page_size = ps;
                    }
                }
            }
            continue;
        }
        let Some((k, v)) = trim.split_once(':') else {
            continue;
        };
        let key = k.trim();
        let val_str = v.trim().trim_end_matches('.');
        let Ok(pages) = val_str.parse::<u64>() else {
            continue;
        };
        match key {
            "Pages active" => {
                active_pages = pages;
                saw_any = true;
            }
            "Pages wired down" => {
                wired_pages = pages;
                saw_any = true;
            }
            "Pages occupied by compressor" => {
                compressed_pages = pages;
                saw_any = true;
            }
            _ => {}
        }
    }

    if !saw_any {
        return None;
    }
    let total_mb = (total_bytes / (1024 * 1024)).max(1);
    let used_bytes = active_pages
        .saturating_add(wired_pages)
        .saturating_add(compressed_pages)
        .saturating_mul(page_size);
    let used_mb = (used_bytes / (1024 * 1024)).min(total_mb);
    Some((used_mb, total_mb))
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_boottime(content: &str, now_unix_secs: u64) -> Option<String> {
    let pos = content.find("sec =")?;
    let rest = content[pos + "sec =".len()..].trim_start();
    let num_str: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    let boot_sec = num_str.parse::<u64>().ok()?;
    Some(format_uptime_seconds(now_unix_secs.saturating_sub(boot_sec) as f64))
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_netstat_ibn(content: &str) -> (Option<u64>, Option<u64>) {
    use std::collections::HashSet;

    let mut seen = HashSet::new();
    let mut total_rx: u64 = 0;
    let mut total_tx: u64 = 0;
    let mut has_any = false;

    for line in content.lines().skip(1) {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 10 {
            continue;
        }
        let iface = parts[0].trim_end_matches('*');
        if !parts[2].starts_with("<Link#") {
            continue;
        }
        if iface.is_empty()
            || iface.starts_with("lo")
            || iface.starts_with("gif")
            || iface.starts_with("stf")
            || iface.starts_with("awdl")
            || iface.starts_with("llw")
            || iface.starts_with("utun")
            || iface.starts_with("bridge")
            || iface.starts_with("ap")
            || iface.starts_with("anpi")
            || iface.starts_with("XHC")
        {
            continue;
        }
        if !seen.insert(iface.to_string()) {
            continue;
        }
        // With link address column (11+ fields): Name Mtu <Link#N> Addr Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
        // Without link address column (10 fields): Name Mtu <Link#N> Ipkts Ierrs Ibytes Opkts Oerrs Obytes Coll
        let (rx_idx, tx_idx) = if parts.len() >= 11 { (6, 9) } else { (5, 8) };
        let (Ok(rx), Ok(tx)) = (parts[rx_idx].parse::<u64>(), parts[tx_idx].parse::<u64>()) else {
            continue;
        };
        total_rx = total_rx.saturating_add(rx);
        total_tx = total_tx.saturating_add(tx);
        has_any = true;
    }

    if has_any {
        (Some(total_rx), Some(total_tx))
    } else {
        (None, None)
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn unix_local_hostname() -> Option<String> {
    use std::sync::OnceLock;
    static HOST: OnceLock<Option<String>> = OnceLock::new();
    HOST.get_or_init(|| {
        if let Ok(h) = std::env::var("HOSTNAME") {
            let t = h.trim();
            if !t.is_empty() {
                return Some(t.split('.').next().unwrap_or(t).to_string());
            }
        }
        if let Ok(out) = std::process::Command::new("hostname")
            .arg("-s")
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
        {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if !s.is_empty() {
                    return Some(s);
                }
            }
        }
        if let Ok(raw) = std::fs::read_to_string("/etc/hostname") {
            let s = raw.trim();
            if !s.is_empty() {
                return Some(s.split('.').next().unwrap_or(s).to_string());
            }
        }
        None
    })
    .clone()
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn read_local_unix_disks() -> (f32, f32, f32, Vec<DiskMountInfo>) {
    {
        let guard = LOCAL_DISK_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, used, total, pct, ref disks)) = *guard {
            if at.elapsed() < Duration::from_secs(5) {
                return (used, total, pct, disks.clone());
            }
        }
    }
    let result = std::process::Command::new("df")
        .arg("-lPk")
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|o| o.status.success())
        .map(|o| parse_posix_df_pk_output(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_else(|| (0.0, 1.0, 0.0, Vec::new()));

    {
        let mut guard = LOCAL_DISK_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some((Instant::now(), result.0, result.1, result.2, result.3.clone()));
    }
    result
}

#[cfg(target_os = "macos")]
fn read_macos_cpu_ticks() -> Option<(u64, u64)> {
    const HOST_CPU_LOAD_INFO: i32 = 3;
    const HOST_CPU_LOAD_INFO_COUNT: u32 = 4;
    unsafe extern "C" {
        fn mach_host_self() -> u32;
        fn host_statistics(
            host_priv: u32,
            flavor: i32,
            host_info_out: *mut i32,
            host_info_out_cnt: *mut u32,
        ) -> i32;
        fn mach_port_deallocate(task: u32, name: u32) -> i32;
        static mach_task_self_: u32;
    }

    let mut ticks = [0u32; 4];
    let mut count = HOST_CPU_LOAD_INFO_COUNT;
    // SAFETY: `ticks` holds exactly `HOST_CPU_LOAD_INFO_COUNT` (4) `u32` elements matching
    // Mach `host_cpu_load_info_data_t` across both Intel x86_64 and Apple Silicon arm64.
    unsafe {
        let host = mach_host_self();
        let kr = host_statistics(
            host,
            HOST_CPU_LOAD_INFO,
            ticks.as_mut_ptr() as *mut i32,
            &mut count,
        );
        let _ = mach_port_deallocate(mach_task_self_, host);
        if kr != 0 {
            return None;
        }
    }
    let user = ticks[0] as u64;
    let sys = ticks[1] as u64;
    let idle = ticks[2] as u64;
    let nice = ticks[3] as u64;
    let total = user.saturating_add(sys).saturating_add(idle).saturating_add(nice);
    if total == 0 {
        None
    } else {
        Some((idle, total))
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[allow(clippy::too_many_arguments)]
fn build_smoothed_unix_local_metrics(
    tracker_key: &str,
    os_name: String,
    os_kernel: Option<String>,
    hostname: Option<String>,
    uptime: String,
    read_cpu: impl Fn() -> Option<(u64, u64)>,
    raw_mem: Option<(u64, u64)>,
    net_bytes: (Option<u64>, Option<u64>),
) -> SystemMetrics {
    let (disk_used_gb, disk_total_gb, disk_percent, disks) = read_local_unix_disks();
    let local_ip = get_local_primary_ip();
    let cores = num_cpus();

    let prev_opt = {
        let mut guard = STATS_TRACKER.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.get(tracker_key).cloned()
    };

    let (raw_used_mb, memory_total_mb) = raw_mem.unwrap_or((0, 1));

    // Reuse smoothed sample within 1.2s so multiple split local tabs share one lightweight probe
    if let Some(ref prev) = prev_opt {
        if prev.last_time.elapsed() < Duration::from_millis(1200) && memory_total_mb > 0 {
            let mem_used = if prev.last_mem_used_mb > 0 {
                prev.last_mem_used_mb.min(memory_total_mb)
            } else {
                raw_used_mb
            };
            let mem_pct = ((mem_used as f32 / memory_total_mb as f32) * 1000.0).round() / 10.0;
            return SystemMetrics {
                os_name,
                os_kernel,
                hostname,
                cpu_usage: prev.last_cpu_usage,
                cpu_cores: cores,
                memory_used_mb: mem_used,
                memory_total_mb,
                memory_percent: mem_pct,
                disk_used_gb,
                disk_total_gb,
                disk_percent,
                disks,
                uptime,
                ip: local_ip,
                net_upload_speed: prev.last_net_up.clone(),
                net_download_speed: prev.last_net_down.clone(),
                welcome_banner: None,
            };
        }
    }

    let memory_used_mb = if let Some(ref prev) = prev_opt {
        if prev.last_mem_used_mb > 0 && raw_used_mb > 0 {
            let diff = (raw_used_mb as i64 - prev.last_mem_used_mb as i64).abs();
            if diff < 64 {
                prev.last_mem_used_mb.min(memory_total_mb)
            } else {
                (((prev.last_mem_used_mb as f64 * 0.75) + (raw_used_mb as f64 * 0.25)).round() as u64)
                    .min(memory_total_mb)
            }
        } else {
            raw_used_mb
        }
    } else {
        raw_used_mb
    };
    let memory_percent = if memory_total_mb > 0 {
        ((memory_used_mb as f32 / memory_total_mb as f32) * 1000.0).round() / 10.0
    } else {
        0.0
    };

    // On first call (no previous sample), take a quick 80ms baseline delta so frame 1 shows
    // real CPU utilization immediately instead of a hardcoded placeholder percentage.
    let (cur_cpu_idle, cur_cpu_total, cpu_usage) = if let Some(ref prev) = prev_opt {
        let cur = read_cpu().unwrap_or((prev.last_cpu_idle, prev.last_cpu_total));
        let total_diff = cur.1.saturating_sub(prev.last_cpu_total);
        let idle_diff = cur.0.saturating_sub(prev.last_cpu_idle);
        let pct = if total_diff > 0 {
            let busy = total_diff.saturating_sub(idle_diff);
            let raw_cpu = ((busy as f32 / total_diff as f32) * 100.0).clamp(0.0, 100.0);
            ((prev.last_cpu_usage * 0.6 + raw_cpu * 0.4) * 10.0).round() / 10.0
        } else {
            prev.last_cpu_usage
        };
        (cur.0, cur.1, pct)
    } else if let Some(first) = read_cpu() {
        std::thread::sleep(Duration::from_millis(80));
        if let Some(second) = read_cpu() {
            let total_diff = second.1.saturating_sub(first.1);
            let idle_diff = second.0.saturating_sub(first.0);
            let pct = if total_diff > 0 {
                let busy = total_diff.saturating_sub(idle_diff);
                (((busy as f32 / total_diff as f32) * 100.0).clamp(0.0, 100.0) * 10.0).round()
                    / 10.0
            } else {
                0.0
            };
            (second.0, second.1, pct)
        } else {
            (first.0, first.1, 0.0)
        }
    } else {
        (0, 0, 0.0)
    };

    let mut net_upload_speed = "0 B/s".to_string();
    let mut net_download_speed = "0 B/s".to_string();
    let mut next_rx = prev_opt.as_ref().map(|p| p.last_rx_bytes).unwrap_or(0);
    let mut next_tx = prev_opt.as_ref().map(|p| p.last_tx_bytes).unwrap_or(0);

    if let (Some(cur_rx), Some(cur_tx)) = net_bytes {
        if let Some(ref prev) = prev_opt {
            let elapsed_secs = prev.last_time.elapsed().as_secs_f32().max(0.5);
            let rx_diff = cur_rx.saturating_sub(prev.last_rx_bytes);
            let tx_diff = cur_tx.saturating_sub(prev.last_tx_bytes);
            net_download_speed = format_network_speed(rx_diff as f32 / elapsed_secs);
            net_upload_speed = format_network_speed(tx_diff as f32 / elapsed_secs);
        }
        next_rx = cur_rx;
        next_tx = cur_tx;
    }

    {
        let mut guard = STATS_TRACKER.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(
            tracker_key.to_string(),
            HostTrackedStats {
                last_rx_bytes: next_rx,
                last_tx_bytes: next_tx,
                last_cpu_idle: cur_cpu_idle,
                last_cpu_total: cur_cpu_total,
                last_mem_used_mb: memory_used_mb,
                last_cpu_usage: cpu_usage,
                last_net_up: net_upload_speed.clone(),
                last_net_down: net_download_speed.clone(),
                last_time: Instant::now(),
            },
        );
    }

    SystemMetrics {
        os_name,
        os_kernel,
        hostname,
        cpu_usage,
        cpu_cores: cores,
        memory_used_mb,
        memory_total_mb,
        memory_percent,
        disk_used_gb,
        disk_total_gb,
        disk_percent,
        disks,
        uptime,
        ip: local_ip,
        net_upload_speed,
        net_download_speed,
        welcome_banner: None,
    }
}

pub fn format_network_speed(bytes_per_sec: f32) -> String {
    if bytes_per_sec >= 1024.0 * 1024.0 {
        format!("{:.1} MB/s", bytes_per_sec / (1024.0 * 1024.0))
    } else if bytes_per_sec >= 1024.0 {
        format!("{:.1} KB/s", bytes_per_sec / 1024.0)
    } else {
        format!("{:.0} B/s", bytes_per_sec)
    }
}

#[derive(Clone)]
pub struct SessionMonitorHandle {
    pub metrics: Arc<Mutex<Option<SystemMetrics>>>,
    pub is_connected: Arc<Mutex<bool>>,
    pub last_error: Arc<Mutex<Option<String>>>,
    pub child_pid: u32,
    pub askpass_file: Option<std::path::PathBuf>,
}

static ACTIVE_MONITORS: Mutex<Option<HashMap<String, SessionMonitorHandle>>> = Mutex::new(None);

fn parse_metrics_block(
    block_lines: &[String],
    host: &str,
    os_name: &str,
    os_kernel: Option<&str>,
    hostname: Option<&str>,
    cpu_cores: usize,
    last_rx: &mut Option<u64>,
    last_tx: &mut Option<u64>,
    last_cpu_idle: &mut Option<u64>,
    last_cpu_total: &mut Option<u64>,
    last_time: &mut Instant,
) -> SystemMetrics {
    let mut uptime = "Running".to_string();
    let mut cur_rx: Option<u64> = None;
    let mut cur_tx: Option<u64> = None;
    let mut parsed_cpu_idle: Option<u64> = None;
    let mut parsed_cpu_total: Option<u64> = None;
    let mut memory_used_mb = 0u64;
    let mut memory_total_mb = 1u64;
    let mut disk_used_gb = 0.0f32;
    let mut disk_total_gb = 1.0f32;
    let mut disks: Vec<DiskMountInfo> = Vec::new();
    let mut dynamic_hostname: Option<String> = hostname.map(|s| s.to_string());
    let mut dynamic_ip: Option<String> = None;

    for line in block_lines {
        let trim = line.trim();
        if trim.is_empty() {
            continue;
        }

        if let Some(hn) = trim.strip_prefix("HOSTNAME=") {
            let hn_clean = hn.trim();
            if !hn_clean.is_empty() {
                dynamic_hostname = Some(hn_clean.to_string());
            }
            continue;
        }

        if let Some(raw_ip) = trim.strip_prefix("IP=") {
            let ip_clean = raw_ip.trim();
            if !ip_clean.is_empty() && ip_clean != "127.0.0.1" && ip_clean != "localhost" {
                dynamic_ip = Some(ip_clean.to_string());
            }
            continue;
        }

        if let Some(disk_raw) = trim.strip_prefix("DISK=") {
            let parts: Vec<&str> = disk_raw.split('|').collect();
            if parts.len() >= 4 {
                let fs = parts[0].trim().to_string();
                let mount = parts[1].trim().to_string();
                let total_m: f32 = parts[2].trim().parse().unwrap_or(0.0);
                let used_m: f32 = parts[3].trim().parse().unwrap_or(0.0);
                if total_m > 0.0 {
                    let t_gb = (total_m / 1024.0 * 10.0).round() / 10.0;
                    let u_gb = (used_m / 1024.0 * 10.0).round() / 10.0;
                    let pct = ((used_m / total_m) * 100.0 * 10.0).round() / 10.0;
                    if mount == "/" || disk_total_gb <= 1.0 {
                        disk_total_gb = t_gb.max(0.1);
                        disk_used_gb = u_gb;
                    }
                    disks.push(DiskMountInfo {
                        filesystem: fs,
                        mount_point: mount,
                        used_gb: u_gb,
                        total_gb: t_gb,
                        percent: pct,
                    });
                }
            }
            continue;
        }

        // 1. uptime: "/proc/uptime" has two numbers, e.g. "123456.78 234567.89"
        if uptime == "Running" && trim.contains('.') && !trim.contains('/') && !trim.starts_with("cpu") && !trim.contains(':') {
            if let Some(first) = trim.split_whitespace().next() {
                if let Ok(secs) = first.parse::<f64>() {
                    uptime = format_uptime_seconds(secs);
                    continue;
                }
            }
        }

        // 2. net rx tx: "rx_bytes tx_bytes"
        if cur_rx.is_none() && trim.chars().all(|c| c.is_ascii_digit() || c.is_whitespace()) && trim.contains(' ') {
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 2 {
                if let (Ok(rx), Ok(tx)) = (parts[0].parse::<u64>(), parts[1].parse::<u64>()) {
                    cur_rx = Some(rx);
                    cur_tx = Some(tx);
                    continue;
                }
            }
        }

        // 3. cpu stat: "cpu 123 456 ..."
        if trim.starts_with("cpu ") {
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 5 {
                let user: u64 = parts[1].parse().unwrap_or(0);
                let nice: u64 = parts[2].parse().unwrap_or(0);
                let system: u64 = parts[3].parse().unwrap_or(0);
                let idle: u64 = parts[4].parse().unwrap_or(0);
                let iowait: u64 = parts.get(5).and_then(|s| s.parse().ok()).unwrap_or(0);
                let irq: u64 = parts.get(6).and_then(|s| s.parse().ok()).unwrap_or(0);
                let softirq: u64 = parts.get(7).and_then(|s| s.parse().ok()).unwrap_or(0);
                let steal: u64 = parts.get(8).and_then(|s| s.parse().ok()).unwrap_or(0);

                let idle_all = idle + iowait;
                let total = user + nice + system + idle + iowait + irq + softirq + steal;
                parsed_cpu_idle = Some(idle_all);
                parsed_cpu_total = Some(total);
            }
            continue;
        }

        // 4. meminfo: "MemTotal: 4096000 kB"
        if trim.starts_with("MemTotal:") {
            if let Some(val_str) = trim.split_whitespace().nth(1) {
                if let Ok(kb) = val_str.parse::<u64>() {
                    memory_total_mb = kb / 1024;
                }
            }
            continue;
        } else if trim.starts_with("MemAvailable:") {
            if let Some(val_str) = trim.split_whitespace().nth(1) {
                if let Ok(kb) = val_str.parse::<u64>() {
                    let avail_mb = kb / 1024;
                    memory_used_mb = memory_total_mb.saturating_sub(avail_mb);
                }
            }
            continue;
        }

        // 5. Compatible with single-line df -m /
        if disks.is_empty() && (trim.ends_with(" /") || (trim.contains('/') && !trim.starts_with("Filesystem"))) {
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 4 {
                let total_m: f32 = parts[1].parse().unwrap_or(1024.0);
                let used_m: f32 = parts[2].parse().unwrap_or(0.0);
                disk_total_gb = (total_m / 1024.0 * 10.0).round() / 10.0;
                disk_used_gb = (used_m / 1024.0 * 10.0).round() / 10.0;
                let pct = if disk_total_gb > 0.0 {
                    ((disk_used_gb / disk_total_gb) * 100.0 * 10.0).round() / 10.0
                } else {
                    0.0
                };
                disks.push(DiskMountInfo {
                    filesystem: parts[0].to_string(),
                    mount_point: parts.last().unwrap_or(&"/").to_string(),
                    used_gb: disk_used_gb,
                    total_gb: disk_total_gb,
                    percent: pct,
                });
            }
            continue;
        }
    }

    let memory_percent = if memory_total_mb > 0 {
        ((memory_used_mb as f32 / memory_total_mb as f32) * 100.0 * 10.0).round() / 10.0
    } else {
        0.0
    };

    let disk_percent = if disk_total_gb > 0.0 {
        ((disk_used_gb / disk_total_gb) * 100.0 * 10.0).round() / 10.0
    } else {
        0.0
    };

    let elapsed_secs = last_time.elapsed().as_secs_f32().max(0.1);
    *last_time = Instant::now();

    let mut net_upload_speed = "0.0 KB/s".to_string();
    let mut net_download_speed = "0.0 KB/s".to_string();

    if let (Some(rx), Some(tx)) = (cur_rx, cur_tx) {
        if let (Some(prx), Some(ptx)) = (*last_rx, *last_tx) {
            let rx_diff = if rx >= prx { rx - prx } else { 0 };
            let tx_diff = if tx >= ptx { tx - ptx } else { 0 };
            net_download_speed = format_network_speed(rx_diff as f32 / elapsed_secs);
            net_upload_speed = format_network_speed(tx_diff as f32 / elapsed_secs);
        }
        *last_rx = Some(rx);
        *last_tx = Some(tx);
    }

    let mut cpu_usage = 10.0f32;
    if let (Some(idle), Some(total)) = (parsed_cpu_idle, parsed_cpu_total) {
        if let (Some(pidle), Some(ptotal)) = (*last_cpu_idle, *last_cpu_total) {
            if total > ptotal && idle >= pidle {
                let total_diff = total - ptotal;
                let idle_diff = idle - pidle;
                if total_diff > 0 {
                    let active = total_diff.saturating_sub(idle_diff);
                    cpu_usage = ((active as f32 / total_diff as f32) * 100.0 * 10.0).round() / 10.0;
                }
            }
        }
        *last_cpu_idle = Some(idle);
        *last_cpu_total = Some(total);
    }

    SystemMetrics {
        os_name: os_name.to_string(),
        os_kernel: os_kernel.map(|s| s.to_string()),
        hostname: dynamic_hostname,
        cpu_usage,
        cpu_cores,
        memory_used_mb,
        memory_total_mb,
        memory_percent,
        disk_used_gb,
        disk_total_gb,
        disk_percent,
        disks,
        uptime,
        ip: dynamic_ip.unwrap_or_else(|| {
            if host != "127.0.0.1" && host != "localhost" {
                host.to_string()
            } else {
                "127.0.0.1".to_string()
            }
        }),
        net_upload_speed,
        net_download_speed,
        welcome_banner: None,
    }
}

/// Gets or creates persistent SSH monitoring heartbeat stream
pub fn get_or_create_session_metrics(sess: &RemoteSessionConfig) -> Result<SystemMetrics, String> {
    let session_id = &sess.id;
    let host = sess.host.as_deref().unwrap_or("127.0.0.1");

    // Skip spawning a secondary SSH heartbeat connection on 2FA-protected hosts: opening a
    // second concurrent SSH login within the same 30s TOTP window collides with `DISALLOW_REUSE`,
    // burns `pam_google_authenticator` rate limits, and trips OpenSSH `PerSourcePenalties`.
    if super::session_config_uses_2fa(sess) {
        return Err("SSH_2FA_METRICS_DISABLED: Background SSH metrics polling is disabled for 2FA sessions.".to_string());
    }

    // 0. Check if this is an SSH network switch shell - never run Linux monitoring scripts on switch CLI
    {
        let guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(map) = guard.as_ref() {
            if let Some(shell_arc) = map.get(session_id) {
                let shell = shell_arc.lock().unwrap_or_else(|e| e.into_inner());
                if shell.is_switch {
                    return Ok(SystemMetrics {
                        os_name: "Network Switch CLI".to_string(),
                        os_kernel: None,
                        hostname: shell.hostname.clone(),
                        cpu_usage: 0.0,
                        cpu_cores: 1,
                        memory_used_mb: 0,
                        memory_total_mb: 0,
                        memory_percent: 0.0,
                        disk_used_gb: 0.0,
                        disk_total_gb: 0.0,
                        disk_percent: 0.0,
                        disks: Vec::new(),
                        uptime: "Connected".to_string(),
                        ip: host.to_string(),
                        net_upload_speed: "0.0 KB/s".to_string(),
                        net_download_speed: "0.0 KB/s".to_string(),
                        welcome_banner: shell.welcome_banner.clone(),
                    });
                }
            }
        }
    }

    // 1. Check if background monitoring stream already exists
    {
        let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);

        if let Some(handle) = map.get(session_id) {
            let is_conn = *handle.is_connected.lock().unwrap_or_else(|e| e.into_inner());
            if is_conn {
                if let Some(m) = handle.metrics.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                    return Ok(m);
                } else {
                    return Err("Connecting to remote host...".to_string());
                }
            } else {
                if let Some(err) = handle.last_error.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                    return Err(err);
                } else {
                    return Err("Remote host disconnected".to_string());
                }
            }
        }
    }

    // 2. Launch persistent background SSH monitoring process if needed
    // Smart traffic probing: excludes loopback (lo), container bridges (docker0, br-*),
    // veth pairs, VM interfaces (virbr*, vnet*), K8s overlays, and VPN tunnels so that
    // only real physical/business NIC network traffic is counted.
    let continuous_script = "bash -c 'echo \"===OS_START===\"; echo \"HOSTNAME=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"; uname -srm; cat /etc/os-release 2>/dev/null; grep -c processor /proc/cpuinfo 2>/dev/null; echo \"===OS_END===\"; while true; do echo \"===BLOCK_START===\"; echo \"HOSTNAME=$(hostname -s 2>/dev/null || hostname 2>/dev/null || uname -n 2>/dev/null)\"; echo \"IP=$(ip route get 1.1.1.1 2>/dev/null | awk \"{for(i=1;i<=NF;i++)if(\\$i==\\\"src\\\"){print \\$(i+1);exit}}\" || hostname -I 2>/dev/null | awk \"{print \\$1}\")\"; cat /proc/uptime 2>/dev/null; awk -F: \"NR>2 {ifname=\\$1; gsub(/^[ \\t]+|[ \\t]+$/, \\\"\\\", ifname); split(\\$2, f, \\\" \\\"); if (ifname==\\\"lo\\\") next; all_rx+=f[1]; all_tx+=f[9]; if (ifname !~ /^(lo|docker[0-9]*|veth[0-9a-zA-Z]*|br-[0-9a-f]+|virbr[0-9]*|vnet[0-9]*|tun[0-9]*|tap[0-9]*|cni[0-9]*|flannel[0-9.]*|cali[0-9a-zA-Z]*|dummy[0-9]*|kube[0-9a-zA-Z-]*|wg[0-9]*|sit[0-9]*)/) {rx+=f[1]; tx+=f[9]; matched++}} END {if (matched > 0) print (rx?rx:0), (tx?tx:0); else print (all_rx?all_rx:0), (all_tx?all_tx:0)}\" /proc/net/dev 2>/dev/null; grep \"^cpu \" /proc/stat 2>/dev/null; cat /proc/meminfo 2>/dev/null | grep -E \"^(MemTotal|MemAvailable|MemFree|Buffers|Cached):\" 2>/dev/null; df -Pm 2>/dev/null | awk \"NR>1 && \\$1 !~ /^(tmpfs|devtmpfs|squashfs|overlay|efivarfs|none|udev|cgroup)/ && \\$6 !~ /^\\/(dev|proc|sys|run)/ {print \\\"DISK=\\\" \\$1 \\\"|\\\" \\$6 \\\"|\\\" \\$2 \\\"|\\\" \\$3}\"; echo \"===BLOCK_END===\"; sleep 1.5; done'";

    let (mut child, temp_askpass) = spawn_ssh_child_for_session(sess, continuous_script)?;
    let child_pid = child.id();
    let stdout = child.stdout.take().ok_or("Failed to capture SSH output stream")?;
    let stderr = child.stderr.take();

    let metrics_holder = Arc::new(Mutex::new(None));
    let connected_holder = Arc::new(Mutex::new(true));
    let error_holder = Arc::new(Mutex::new(None));

    let handle = SessionMonitorHandle {
        metrics: Arc::clone(&metrics_holder),
        is_connected: Arc::clone(&connected_holder),
        last_error: Arc::clone(&error_holder),
        child_pid,
        askpass_file: temp_askpass,
    };

    {
        let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
        let map = guard.get_or_insert_with(HashMap::new);
        map.insert(session_id.to_string(), handle);
    }

    // Pre-warm persistent SSH command channel in background for instant response
    let sess_for_shell = sess.clone();
    std::thread::spawn(move || {
        prewarm_persistent_ssh_shell(&sess_for_shell);
    });

    // Drain stderr concurrently on a dedicated thread so verbose SSH warnings never fill the
    // 64KB OS pipe buffer and deadlock stdout while reading metrics.
    let stderr_handle = stderr.map(|mut err_pipe| {
        std::thread::spawn(move || {
            let mut err_str = String::new();
            let _ = err_pipe.read_to_string(&mut err_str);
            err_str
        })
    });

    // Start background reader thread for monitoring stream (takes ownership of `child` to reap cleanly)
    let host_owned = host.to_string();
    let thread_metrics = Arc::clone(&metrics_holder);
    let thread_connected = Arc::clone(&connected_holder);
    let thread_error = Arc::clone(&error_holder);

    std::thread::spawn(move || {
        let mut child = child;
        let reader = std::io::BufReader::new(stdout);
        let mut os_name = "Linux".to_string();
        let mut os_kernel: Option<String> = None;
        let mut hostname: Option<String> = None;
        let mut cpu_cores = 1usize;
        let mut last_rx: Option<u64> = None;
        let mut last_tx: Option<u64> = None;
        let mut last_cpu_idle: Option<u64> = None;
        let mut last_cpu_total: Option<u64> = None;
        let mut last_time = Instant::now();

        let mut in_os = false;
        let mut in_block = false;
        let mut block_lines: Vec<String> = Vec::new();

        for line_res in reader.lines() {
            let line = match line_res {
                Ok(l) => l,
                Err(_) => break,
            };
            let trim = line.trim();

            if trim == "===OS_START===" {
                in_os = true;
                continue;
            }
            if trim == "===OS_END===" {
                in_os = false;
                continue;
            }
            if in_os {
                if let Some(hn) = trim.strip_prefix("HOSTNAME=") {
                    if !hn.trim().is_empty() {
                        hostname = Some(hn.trim().to_string());
                    }
                } else if trim.starts_with("Linux ") {
                    os_kernel = Some(trim.to_string());
                } else if trim.starts_with("PRETTY_NAME=") {
                    let cleaned = trim.trim_start_matches("PRETTY_NAME=").trim_matches('"');
                    if !cleaned.is_empty() {
                        os_name = cleaned.to_string();
                    }
                } else if let Ok(c) = trim.parse::<usize>() {
                    if c > 0 {
                        cpu_cores = c;
                    }
                }
                continue;
            }

            if trim == "===BLOCK_START===" {
                in_block = true;
                block_lines.clear();
                continue;
            }
            if trim == "===BLOCK_END===" {
                in_block = false;
                let parsed = parse_metrics_block(
                    &block_lines,
                    &host_owned,
                    &os_name,
                    os_kernel.as_deref(),
                    hostname.as_deref(),
                    cpu_cores,
                    &mut last_rx,
                    &mut last_tx,
                    &mut last_cpu_idle,
                    &mut last_cpu_total,
                    &mut last_time,
                );
                if parsed.hostname.is_some() {
                    hostname = parsed.hostname.clone();
                }
                *thread_metrics.lock().unwrap_or_else(|e| e.into_inner()) = Some(parsed);
                *thread_connected.lock().unwrap_or_else(|e| e.into_inner()) = true;
                continue;
            }

            if in_block {
                block_lines.push(trim.to_string());
            }
        }

        // Reap child process to prevent Unix zombies, then collect concurrently drained stderr
        let _ = child.wait();
        let mut err_msg = "Remote SSH heartbeat disconnected".to_string();
        if let Some(sh) = stderr_handle {
            if let Ok(err_str) = sh.join() {
                let cleaned = err_str
                    .lines()
                    .filter(|l| !l.contains("Warning: Permanently added"))
                    .collect::<Vec<&str>>()
                    .join(" ");
                if !cleaned.trim().is_empty() {
                    err_msg = format!("SSH exited: {}", cleaned.trim());
                }
            }
        }
        *thread_connected.lock().unwrap_or_else(|e| e.into_inner()) = false;
        *thread_error.lock().unwrap_or_else(|e| e.into_inner()) = Some(err_msg);
    });

    // Wait up to 1.5s for initial metrics packet
    let wait_start = Instant::now();
    while wait_start.elapsed() < Duration::from_millis(1500) {
        if let Some(m) = metrics_holder.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Ok(m);
        }
        if !*connected_holder.lock().unwrap_or_else(|e| e.into_inner()) {
            if let Some(err) = error_holder.lock().unwrap_or_else(|e| e.into_inner()).clone() {
                return Err(err);
            }
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    if let Some(m) = metrics_holder.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return Ok(m);
    }
    if !*connected_holder.lock().unwrap_or_else(|e| e.into_inner()) {
        if let Some(err) = error_holder.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Err(err);
        }
    }
    Err("Connecting to remote host...".to_string())
}

/// Stops all active SSH monitors, persistent SSH shells, and removes temporary askpass dirs on exit.
pub fn stop_all_session_monitors() {
    let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        for (_, handle) in map.drain() {
            kill_pid_tree(handle.child_pid);
            if let Some(p) = handle.askpass_file {
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(p);
                } else {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
    }
    drop(guard);

    let mut shell_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = shell_guard.as_mut() {
        for (_, shell_arc) in map.drain() {
            if let Ok(mut shell) = shell_arc.lock() {
                shell.alive = false;
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(p);
                    } else {
                        let _ = std::fs::remove_file(p);
                    }
                }
            }
        }
    }
}

/// Stops background monitoring and command channels for session
pub fn stop_session_monitor(session_id: &str) {
    let mut guard = ACTIVE_MONITORS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = guard.as_mut() {
        if let Some(handle) = map.remove(session_id) {
            kill_pid_tree(handle.child_pid);
            if let Some(p) = handle.askpass_file {
                if p.is_dir() {
                    let _ = std::fs::remove_dir_all(p);
                } else {
                    let _ = std::fs::remove_file(p);
                }
            }
        }
    }
    drop(guard);

    let mut shell_guard = PERSISTENT_SSH_SHELLS.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(map) = shell_guard.as_mut() {
        if let Some(shell_arc) = map.remove(session_id) {
            if let Ok(mut shell) = shell_arc.lock() {
                shell.alive = false;
                kill_pid_tree(shell.child_pid);
                if let Some(p) = shell.askpass_file.take() {
                    if p.is_dir() {
                        let _ = std::fs::remove_dir_all(p);
                    } else {
                        let _ = std::fs::remove_file(p);
                    }
                }
            }
        }
    }
}

pub fn get_local_system_metrics() -> SystemMetrics {
    #[cfg(target_os = "windows")]
    {
        #[repr(C)]
        #[allow(non_snake_case)]
        struct MEMORYSTATUSEX {
            dwLength: u32,
            dwMemoryLoad: u32,
            ullTotalPhys: u64,
            ullAvailPhys: u64,
            ullTotalPageFile: u64,
            ullAvailPageFile: u64,
            ullTotalVirtual: u64,
            ullAvailVirtual: u64,
            ullAvailExtendedVirtual: u64,
        }
        #[repr(C)]
        #[allow(non_snake_case)]
        #[derive(Copy, Clone, Default)]
        struct FILETIME {
            dwLowDateTime: u32,
            dwHighDateTime: u32,
        }
        unsafe extern "system" {
            fn GlobalMemoryStatusEx(lpBuffer: *mut MEMORYSTATUSEX) -> i32;
            fn GetSystemTimes(
                lpIdleTime: *mut FILETIME,
                lpKernelTime: *mut FILETIME,
                lpUserTime: *mut FILETIME,
            ) -> i32;
            fn GetLogicalDrives() -> u32;
            fn GetDiskFreeSpaceExW(
                lpDirectoryName: *const u16,
                lpFreeBytesAvailableToCaller: *mut u64,
                lpTotalNumberOfBytes: *mut u64,
                lpTotalNumberOfFreeBytes: *mut u64,
            ) -> i32;
            fn GetTickCount64() -> u64;
        }
        let local_uptime = unsafe { format_uptime_seconds((GetTickCount64() / 1000) as f64) };

        // Enumerate local disk drives on Windows
        let mut disks: Vec<DiskMountInfo> = Vec::new();
        let mut total_disk_gb = 0.0f32;
        let mut used_disk_gb = 0.0f32;
        unsafe {
            let mask = GetLogicalDrives();
            for i in 0..26u32 {
                if (mask & (1 << i)) != 0 {
                    let drive_letter = (b'A' + i as u8) as char;
                    let root_path: Vec<u16> = format!("{}:\\\0", drive_letter).encode_utf16().collect();
                    let mut avail: u64 = 0;
                    let mut total: u64 = 0;
                    let mut free: u64 = 0;
                    if GetDiskFreeSpaceExW(root_path.as_ptr(), &mut avail, &mut total, &mut free) != 0 && total > 0 {
                        let t_gb = ((total as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() as f32 / 10.0;
                        let u_bytes = total.saturating_sub(free);
                        let u_gb = ((u_bytes as f64 / (1024.0 * 1024.0 * 1024.0)) * 10.0).round() as f32 / 10.0;
                        let pct = ((u_bytes as f64 / total as f64) * 1000.0).round() as f32 / 10.0;
                        total_disk_gb += t_gb;
                        used_disk_gb += u_gb;
                        disks.push(DiskMountInfo {
                            filesystem: format!("Local Disk ({}:)", drive_letter),
                            mount_point: format!("{}:\\", drive_letter),
                            used_gb: u_gb,
                            total_gb: t_gb,
                            percent: pct,
                        });
                    }
                }
            }
        }
        let summary_total_gb = if total_disk_gb > 0.0 {
            (total_disk_gb * 10.0).round() / 10.0
        } else {
            512.0
        };
        let summary_used_gb = if total_disk_gb > 0.0 {
            (used_disk_gb * 10.0).round() / 10.0
        } else {
            128.0
        };
        let summary_disk_pct = if summary_total_gb > 0.0 {
            ((summary_used_gb / summary_total_gb) * 100.0 * 10.0).round() / 10.0
        } else {
            25.0
        };
        let local_hostname = std::env::var("COMPUTERNAME").ok();

        let mut mem = MEMORYSTATUSEX {
            dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
            dwMemoryLoad: 0,
            ullTotalPhys: 0,
            ullAvailPhys: 0,
            ullTotalPageFile: 0,
            ullAvailPageFile: 0,
            ullTotalVirtual: 0,
            ullAvailVirtual: 0,
            ullAvailExtendedVirtual: 0,
        };

        let (raw_used_mb, memory_total_mb) = unsafe {
            if GlobalMemoryStatusEx(&mut mem) != 0 {
                let total_mb = mem.ullTotalPhys / (1024 * 1024);
                let avail_mb = mem.ullAvailPhys / (1024 * 1024);
                let used_mb = total_mb.saturating_sub(avail_mb);
                (used_mb, total_mb)
            } else {
                (8192, 32768)
            }
        };

        let (cur_cpu_idle, cur_cpu_total) = unsafe {
            let mut idle = FILETIME::default();
            let mut kernel = FILETIME::default();
            let mut user = FILETIME::default();
            if GetSystemTimes(&mut idle, &mut kernel, &mut user) != 0 {
                let to_u64 = |ft: FILETIME| ((ft.dwHighDateTime as u64) << 32) | (ft.dwLowDateTime as u64);
                let i = to_u64(idle);
                let k = to_u64(kernel);
                let u = to_u64(user);
                (i, k.saturating_add(u))
            } else {
                (0, 0)
            }
        };

        let local_key = "local_windows".to_string();
        let prev_opt = {
            let mut tracker_guard = STATS_TRACKER.lock().unwrap_or_else(|e| e.into_inner());
            let map = tracker_guard.get_or_insert_with(HashMap::new);
            map.get(&local_key).cloned()
        };

        let local_ip = get_local_primary_ip();

        // Use smoothed metrics if last sample was <1.2s ago
        if let Some(ref prev) = prev_opt {
            if prev.last_time.elapsed() < Duration::from_millis(1200) && prev.last_mem_used_mb > 0 {
                let pct = if memory_total_mb > 0 {
                    ((prev.last_mem_used_mb as f32 / memory_total_mb as f32) * 100.0).round()
                } else {
                    0.0
                };
                return SystemMetrics {
                    os_name: "Windows 11 (PowerShell UTF-8)".to_string(),
                    os_kernel: Some("Windows NT 10.0 (Build 22631 x86_64)".to_string()),
                    hostname: local_hostname,
                    cpu_usage: prev.last_cpu_usage,
                    cpu_cores: num_cpus(),
                    memory_used_mb: prev.last_mem_used_mb,
                    memory_total_mb,
                    memory_percent: pct,
                    disk_used_gb: summary_used_gb,
                    disk_total_gb: summary_total_gb,
                    disk_percent: summary_disk_pct,
                    disks,
                    uptime: local_uptime,
                    ip: local_ip.clone(),
                    net_upload_speed: prev.last_net_up.clone(),
                    net_download_speed: prev.last_net_down.clone(),
                    welcome_banner: None,
                };
            }
        }

        // Apply exponential moving average (EMA) and deadband filtering
        let memory_used_mb = if let Some(ref prev) = prev_opt {
            if prev.last_mem_used_mb > 0 {
                let diff = (raw_used_mb as i64 - prev.last_mem_used_mb as i64).abs();
                if diff < 96 {
                    prev.last_mem_used_mb
                } else {
                    ((prev.last_mem_used_mb as f64 * 0.75) + (raw_used_mb as f64 * 0.25)).round() as u64
                }
            } else {
                raw_used_mb
            }
        } else {
            raw_used_mb
        };

        let memory_percent = if memory_total_mb > 0 {
            ((memory_used_mb as f32 / memory_total_mb as f32) * 100.0).round()
        } else {
            0.0
        };

        // Calculate real CPU utilization with EMA smoothing
        let cpu_usage = if let Some(ref prev) = prev_opt {
            let total_diff = cur_cpu_total.saturating_sub(prev.last_cpu_total);
            let idle_diff = cur_cpu_idle.saturating_sub(prev.last_cpu_idle);
            if total_diff > 0 && cur_cpu_total > 0 {
                let busy = total_diff.saturating_sub(idle_diff);
                let raw_cpu = ((busy as f32 / total_diff as f32) * 100.0).clamp(0.5, 100.0);
                let smoothed = prev.last_cpu_usage * 0.6 + raw_cpu * 0.4;
                (smoothed * 10.0).round() / 10.0
            } else {
                prev.last_cpu_usage
            }
        } else {
            8.5
        };

        let (rx_bytes, tx_bytes) = get_windows_net_bytes();
        let mut net_upload_speed = "0.0 KB/s".to_string();
        let mut net_download_speed = "0.0 KB/s".to_string();
        let mut next_rx = prev_opt.as_ref().map(|p| p.last_rx_bytes).unwrap_or(0);
        let mut next_tx = prev_opt.as_ref().map(|p| p.last_tx_bytes).unwrap_or(0);

        if let (Some(cur_rx), Some(cur_tx)) = (rx_bytes, tx_bytes) {
            if let Some(ref prev) = prev_opt {
                let elapsed_secs = prev.last_time.elapsed().as_secs_f32().max(0.5);
                let rx_diff = if cur_rx >= prev.last_rx_bytes { cur_rx - prev.last_rx_bytes } else { 0 };
                let tx_diff = if cur_tx >= prev.last_tx_bytes { cur_tx - prev.last_tx_bytes } else { 0 };

                net_download_speed = format_network_speed(rx_diff as f32 / elapsed_secs);
                net_upload_speed = format_network_speed(tx_diff as f32 / elapsed_secs);
            }
            next_rx = cur_rx;
            next_tx = cur_tx;
        }

        {
            let mut tracker_guard = STATS_TRACKER.lock().unwrap_or_else(|e| e.into_inner());
            let map = tracker_guard.get_or_insert_with(HashMap::new);
            map.insert(local_key, HostTrackedStats {
                last_rx_bytes: next_rx,
                last_tx_bytes: next_tx,
                last_cpu_idle: cur_cpu_idle,
                last_cpu_total: cur_cpu_total,
                last_mem_used_mb: memory_used_mb,
                last_cpu_usage: cpu_usage,
                last_net_up: net_upload_speed.clone(),
                last_net_down: net_download_speed.clone(),
                last_time: Instant::now(),
            });
        }

        SystemMetrics {
            os_name: "Windows 11 (PowerShell UTF-8)".to_string(),
            os_kernel: Some("Windows NT 10.0 (Build 22631 x86_64)".to_string()),
            hostname: local_hostname,
            cpu_usage,
            cpu_cores: num_cpus(),
            memory_used_mb,
            memory_total_mb,
            memory_percent,
            disk_used_gb: summary_used_gb,
            disk_total_gb: summary_total_gb,
            disk_percent: summary_disk_pct,
            disks,
            uptime: local_uptime,
            ip: local_ip,
            net_upload_speed,
            net_download_speed,
            welcome_banner: None,
        }
    }
    #[cfg(target_os = "linux")]
    {
        use std::sync::OnceLock;
        static LINUX_OS_META: OnceLock<(String, Option<String>)> = OnceLock::new();
        let (os_name, os_kernel) = LINUX_OS_META
            .get_or_init(|| {
                let name = std::fs::read_to_string("/etc/os-release")
                    .ok()
                    .and_then(|s| parse_linux_os_release(&s))
                    .unwrap_or_else(|| "Linux".to_string());
                let kernel = std::fs::read_to_string("/proc/sys/kernel/osrelease")
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .map(|k| format!("{} ({})", k, std::env::consts::ARCH));
                (name, kernel)
            })
            .clone();

        let uptime = std::fs::read_to_string("/proc/uptime")
            .ok()
            .and_then(|s| s.split_whitespace().next()?.parse::<f64>().ok())
            .map(format_uptime_seconds)
            .unwrap_or_else(|| "Running".to_string());

        let raw_mem = std::fs::read_to_string("/proc/meminfo")
            .ok()
            .and_then(|s| parse_linux_meminfo(&s));

        let net_bytes = std::fs::read_to_string("/proc/net/dev")
            .ok()
            .map(|s| parse_linux_net_dev(&s))
            .unwrap_or((None, None));

        build_smoothed_unix_local_metrics(
            "local_linux",
            os_name,
            os_kernel,
            unix_local_hostname(),
            uptime,
            || {
                std::fs::read_to_string("/proc/stat")
                    .ok()
                    .and_then(|s| parse_linux_proc_stat(&s))
            },
            raw_mem,
            net_bytes,
        )
    }
    #[cfg(target_os = "macos")]
    {
        use std::sync::OnceLock;
        use std::time::{SystemTime, UNIX_EPOCH};
        static MACOS_META: OnceLock<(String, Option<String>, u64)> = OnceLock::new();
        let (os_name, os_kernel, total_mem_bytes) = MACOS_META
            .get_or_init(|| {
                let run_trim = |prog: &str, args: &[&str]| -> Option<String> {
                    std::process::Command::new(prog)
                        .args(args)
                        .stdin(std::process::Stdio::null())
                        .stderr(std::process::Stdio::null())
                        .output()
                        .ok()
                        .filter(|o| o.status.success())
                        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                        .filter(|s| !s.is_empty())
                };
                let prod = run_trim("sw_vers", &["-productName"]).unwrap_or_else(|| "macOS".to_string());
                let ver = run_trim("sw_vers", &["-productVersion"]).unwrap_or_default();
                let name = if ver.is_empty() {
                    prod
                } else {
                    format!("{} {}", prod, ver)
                };
                let rel = run_trim("uname", &["-r"]);
                let arch = run_trim("uname", &["-m"]).unwrap_or_else(|| std::env::consts::ARCH.to_string());
                let kernel = rel.map(|r| format!("Darwin {} ({})", r, arch));
                let mem_bytes = run_trim("sysctl", &["-n", "hw.memsize"])
                    .and_then(|s| s.parse::<u64>().ok())
                    .unwrap_or(0);
                (name, kernel, mem_bytes)
            })
            .clone();

        let now_secs = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let uptime = std::process::Command::new("sysctl")
            .args(["-n", "kern.boottime"])
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| parse_macos_boottime(&String::from_utf8_lossy(&o.stdout), now_secs))
            .unwrap_or_else(|| "Running".to_string());

        let raw_mem = std::process::Command::new("vm_stat")
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| parse_macos_vm_stat(&String::from_utf8_lossy(&o.stdout), total_mem_bytes));

        let net_bytes = std::process::Command::new("netstat")
            .arg("-ibn")
            .stdin(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .output()
            .ok()
            .filter(|o| o.status.success())
            .map(|o| parse_macos_netstat_ibn(&String::from_utf8_lossy(&o.stdout)))
            .unwrap_or((None, None));

        build_smoothed_unix_local_metrics(
            "local_macos",
            os_name,
            os_kernel,
            unix_local_hostname(),
            uptime,
            read_macos_cpu_ticks,
            raw_mem,
            net_bytes,
        )
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
    {
        SystemMetrics {
            os_name: std::env::consts::OS.to_string(),
            os_kernel: Some(std::env::consts::ARCH.to_string()),
            hostname: std::env::var("HOSTNAME").ok(),
            cpu_usage: 0.0,
            cpu_cores: num_cpus(),
            memory_used_mb: 0,
            memory_total_mb: 1,
            memory_percent: 0.0,
            disk_used_gb: 0.0,
            disk_total_gb: 1.0,
            disk_percent: 0.0,
            disks: Vec::new(),
            uptime: "Running".to_string(),
            ip: get_local_primary_ip(),
            net_upload_speed: "0 B/s".to_string(),
            net_download_speed: "0 B/s".to_string(),
            welcome_banner: None,
        }
    }
}

/// Resolves the primary outbound business LAN/WAN IP address (skipping loopback 127.0.0.1)
pub fn get_local_primary_ip() -> String {
    // 1. Connectionless UDP route query: queries OS kernel routing table for preferred outbound adapter IP
    if let Ok(socket) = std::net::UdpSocket::bind("0.0.0.0:0") {
        if socket.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = socket.local_addr() {
                let ip = addr.ip();
                if !ip.is_loopback() && !ip.is_unspecified() {
                    return ip.to_string();
                }
            }
        }
    }
    // 2. Fallback: query host addresses
    if let Ok(hostname) = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")) {
        use std::net::ToSocketAddrs;
        if let Ok(mut addrs) = (hostname.as_str(), 0).to_socket_addrs() {
            if let Some(addr) = addrs.find(|a| a.is_ipv4() && !a.ip().is_loopback() && !a.ip().is_unspecified()) {
                return addr.ip().to_string();
            }
        }
    }
    "127.0.0.1".to_string()
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[allow(non_snake_case)]
struct MIB_IF_ROW2 {
    InterfaceLuid: u64,
    InterfaceIndex: u32,
    InterfaceGuid: [u8; 16],
    Alias: [u16; 257],
    Description: [u16; 257],
    PhysicalAddressLength: u32,
    PhysicalAddress: [u8; 32],
    PermanentPhysicalAddress: [u8; 32],
    Mtu: u32,
    Type: u32,
    TunnelType: u32,
    MediaType: u32,
    PhysicalMediaType: u32,
    AccessType: u32,
    DirectionType: u32,
    InterfaceAndOperStatusFlags: u8,
    _pad1: [u8; 3],
    OperStatus: u32,
    AdminStatus: u32,
    MediaConnectState: u32,
    NetworkGuid: [u8; 16],
    ConnectionType: u32,
    _pad2: [u8; 4],
    TransmitLinkSpeed: u64,
    ReceiveLinkSpeed: u64,
    InOctets: u64,
    InUcastPkts: u64,
    InNUcastPkts: u64,
    InDiscards: u64,
    InErrors: u64,
    InUnknownProtos: u64,
    InUcastOctets: u64,
    InMulticastOctets: u64,
    InBroadcastOctets: u64,
    OutOctets: u64,
    OutUcastPkts: u64,
    OutNUcastPkts: u64,
    OutDiscards: u64,
    OutErrors: u64,
    OutUcastOctets: u64,
    OutMulticastOctets: u64,
    OutBroadcastOctets: u64,
    OutQLen: u64,
}

#[cfg(target_os = "windows")]
#[repr(C)]
#[allow(non_snake_case)]
struct MIB_IF_TABLE2 {
    NumEntries: u32,
    _pad: u32,
    Table: [MIB_IF_ROW2; 1],
}

#[cfg(target_os = "windows")]
#[link(name = "iphlpapi")]
unsafe extern "system" {
    fn GetIfTable2(Table: *mut *mut MIB_IF_TABLE2) -> u32;
    fn FreeMibTable(Memory: *mut std::ffi::c_void);
}

#[cfg(target_os = "windows")]
pub(super) fn get_windows_net_bytes() -> (Option<u64>, Option<u64>) {
    // 1. Try Windows Win32 API GetIfTable2 to strictly filter out loopback (127.0.0.1) and non-business virtual NICs
    unsafe {
        let mut table_ptr: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
        if GetIfTable2(&mut table_ptr) == 0 && !table_ptr.is_null() {
            let num_entries = (*table_ptr).NumEntries as usize;
            let rows = std::slice::from_raw_parts((*table_ptr).Table.as_ptr(), num_entries);

            let mut hardware_rx: u64 = 0;
            let mut hardware_tx: u64 = 0;
            let mut has_hardware = false;

            let mut non_loopback_rx: u64 = 0;
            let mut non_loopback_tx: u64 = 0;
            let mut has_non_loopback = false;

            for row in rows {
                // Filter out software loopback adapter (Type 24)
                if row.Type == 24 {
                    continue;
                }

                // Check description for known virtual / VPN / container adapters
                let desc_len = row.Description.iter().position(|&c| c == 0).unwrap_or(row.Description.len());
                let desc = String::from_utf16_lossy(&row.Description[..desc_len]).to_lowercase();

                let is_virtual = desc.contains("loopback")
                    || desc.contains("virtual")
                    || desc.contains("vpn")
                    || desc.contains("wsl")
                    || desc.contains("hyper-v")
                    || desc.contains("vmware")
                    || desc.contains("virtualbox")
                    || desc.contains("tap")
                    || desc.contains("tunnel")
                    || desc.contains("wireguard")
                    || desc.contains("tailscale")
                    || desc.contains("sangfor")
                    || desc.contains("bridge")
                    || desc.contains("bluetooth");

                // Connected status: OperStatus 1 (Up) and MediaConnectState 1 (Connected)
                let is_connected = row.OperStatus == 1 && row.MediaConnectState == 1;

                if is_connected && !is_virtual {
                    // Check HardwareInterface bit (Bit 0 of InterfaceAndOperStatusFlags)
                    let is_hardware = (row.InterfaceAndOperStatusFlags & 1) != 0;
                    if is_hardware {
                        hardware_rx += row.InOctets;
                        hardware_tx += row.OutOctets;
                        has_hardware = true;
                    }
                }

                if is_connected && row.Type != 24 {
                    non_loopback_rx += row.InOctets;
                    non_loopback_tx += row.OutOctets;
                    has_non_loopback = true;
                }
            }

            FreeMibTable(table_ptr as *mut std::ffi::c_void);

            if has_hardware {
                return (Some(hardware_rx), Some(hardware_tx));
            } else if has_non_loopback {
                return (Some(non_loopback_rx), Some(non_loopback_tx));
            }
        }
    }

    // 2. Fallback: Language-agnostic parser for `netstat -e`
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;
    let mut cmd = std::process::Command::new("netstat");
    cmd.arg("-e");
    cmd.creation_flags(CREATE_NO_WINDOW);

    if let Ok(output) = cmd.output() {
        let stdout = decode_local_output(&output.stdout);
        for line in stdout.lines() {
            let trim = line.trim();
            let parts: Vec<&str> = trim.split_whitespace().collect();
            if parts.len() >= 3 {
                // Find line with 2 numeric values (e.g. English "Bytes 123 456" or Chinese "字节 123 456")
                if let (Ok(rx), Ok(tx)) = (parts[1].parse::<u64>(), parts[2].parse::<u64>()) {
                    return (Some(rx), Some(tx));
                }
            }
        }
    }

    (None, None)
}

fn num_cpus() -> usize {
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(4)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn format_uptime_seconds_handles_ranges_and_invalid_inputs() {
        assert_eq!(format_uptime_seconds(0.0), "0m");
        assert_eq!(format_uptime_seconds(59.9), "0m");
        assert_eq!(format_uptime_seconds(18.0 * 60.0), "18m");
        assert_eq!(format_uptime_seconds(3.0 * 3600.0 + 12.0 * 60.0), "3h 12m");
        assert_eq!(format_uptime_seconds(2.0 * 86400.0 + 4.0 * 3600.0 + 30.0), "2d 4h");
        assert_eq!(format_uptime_seconds(-5.0), "Running");
        assert_eq!(format_uptime_seconds(f64::NAN), "Running");
        assert_eq!(format_uptime_seconds(f64::INFINITY), "Running");
    }

    #[test]
    fn parse_linux_proc_stat_sums_idle_iowait_and_total() {
        let sample = "\
cpu  100 20 30 400 50 5 10 15 0 0
cpu0 50 10 15 200 25 2 5 7 0 0
";
        assert_eq!(parse_linux_proc_stat(sample), Some((450, 630)));
        assert_eq!(parse_linux_proc_stat("cpu  0 0 0 0\n"), None);
        assert_eq!(parse_linux_proc_stat("intr 123\n"), None);
    }

    #[test]
    fn parse_linux_meminfo_prefers_mem_available_and_falls_back() {
        let with_avail = "\
MemTotal:       16384000 kB
MemFree:         2048000 kB
MemAvailable:   10240000 kB
Buffers:          512000 kB
Cached:          4096000 kB
";
        assert_eq!(parse_linux_meminfo(with_avail), Some((6000, 16000)));

        let legacy = "\
MemTotal:        8192000 kB
MemFree:         1024000 kB
Buffers:          512000 kB
Cached:          2048000 kB
SReclaimable:     512000 kB
";
        assert_eq!(parse_linux_meminfo(legacy), Some((4000, 8000)));
        assert_eq!(parse_linux_meminfo("MemFree: 1024 kB\n"), None);
    }

    #[test]
    fn parse_linux_net_dev_skips_loopback_and_virtual_nics() {
        let sample = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999999 10 0 0 0 0 0 0 888888 10 0 0 0 0 0 0
  eth0: 1000   10 0 0 0 0 0 0 2000   10 0 0 0 0 0 0
docker0: 5000  10 0 0 0 0 0 0 6000   10 0 0 0 0 0 0
vethab12: 7000 10 0 0 0 0 0 0 8000   10 0 0 0 0 0 0
";
        assert_eq!(parse_linux_net_dev(sample), (Some(1000), Some(2000)));

        let virtual_only = "\
Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 999999 10 0 0 0 0 0 0 888888 10 0 0 0 0 0 0
docker0: 5000  10 0 0 0 0 0 0 6000   10 0 0 0 0 0 0
";
        assert_eq!(parse_linux_net_dev(virtual_only), (Some(5000), Some(6000)));
    }

    #[test]
    fn parse_linux_os_release_prefers_pretty_name() {
        let sample = "\
NAME=\"Ubuntu\"
PRETTY_NAME=\"Ubuntu 24.04.1 LTS\"
";
        assert_eq!(
            parse_linux_os_release(sample).as_deref(),
            Some("Ubuntu 24.04.1 LTS")
        );
        let fallback = "NAME='Alpine Linux'\nID=alpine\n";
        assert_eq!(
            parse_linux_os_release(fallback).as_deref(),
            Some("Alpine Linux")
        );
    }

    #[test]
    fn parse_posix_df_pk_handles_linux_and_macos_apfs_and_spaces() {
        let mac_sample = "\
Filesystem     1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s1s1   524288000  10485760 209715200     5%    /
devfs                  200       200         0   100%    /dev
/dev/disk3s6     524288000   2097152 209715200     1%    /System/Volumes/VM
/dev/disk3s5     524288000 104857600 209715200    34%    /System/Volumes/Data
map auto_home            0         0         0   100%    /System/Volumes/Data/home
/dev/disk4s1     104857600  52428800  52428800    50%    /Volumes/My External Drive
";
        let (used, total, pct, disks) = parse_posix_df_pk_output(mac_sample);
        assert_eq!(disks.len(), 2);
        assert_eq!(disks[0].mount_point, "/System/Volumes/Data");
        assert_eq!(disks[1].mount_point, "/Volumes/My External Drive");
        assert!((used - 100.0).abs() < 0.2);
        assert!((total - 500.0).abs() < 0.2);
        assert!((pct - 20.0).abs() < 0.2);

        let linux_sample = "\
Filesystem     1024-blocks     Used Available Capacity Mounted on
tmpfs              4096000     1024   4094976       1% /run
/dev/nvme0n1p2   104857600 41943040  62914560      40% /
";
        let (l_used, l_total, l_pct, l_disks) = parse_posix_df_pk_output(linux_sample);
        assert_eq!(l_disks.len(), 1);
        assert_eq!(l_disks[0].mount_point, "/");
        assert!((l_used - 40.0).abs() < 0.2);
        assert!((l_total - 100.0).abs() < 0.2);
        assert!((l_pct - 40.0).abs() < 0.2);
    }

    #[test]
    fn parse_macos_vm_stat_handles_apple_silicon_page_size_and_clamping() {
        let sample = "\
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                               10000.
Pages active:                            200000.
Pages wired down:                        100000.
Pages occupied by compressor:             50000.
";
        let total_bytes = 16u64 * 1024 * 1024 * 1024;
        // (200000 + 100000 + 50000) * 16384 / (1024*1024) = 5468 MB
        assert_eq!(parse_macos_vm_stat(sample, total_bytes), Some((5468, 16384)));

        // Clamp used_mb to total_mb when pages exceed reported total
        let small_total = 1024u64 * 1024 * 1024;
        assert_eq!(parse_macos_vm_stat(sample, small_total), Some((1024, 1024)));
        assert_eq!(parse_macos_vm_stat(sample, 0), None);
    }

    #[test]
    fn parse_macos_boottime_extracts_uptime() {
        let sample = "{ sec = 1700000000, usec = 123456 } Tue Nov 14 22:13:20 2023\n";
        let now = 1_700_000_000 + 86_400 + 2 * 3600;
        assert_eq!(parse_macos_boottime(sample, now).as_deref(), Some("1d 2h"));
        assert_eq!(parse_macos_boottime("invalid", now), None);
    }

    #[test]
    fn parse_macos_netstat_ibn_handles_mac_and_no_mac_rows_and_dedups() {
        let sample = "\
Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll
lo0        16384 <Link#1>                       1000000     0 9999999999  1000000     0 9999999999     0
en0        1500  <Link#6>      a4:83:e7:11:22:33    500     0      12345      300     0       6789     0
en0        1500  192.168.1/24  192.168.1.10         500     0      12345      300     0       6789     0
en0        1500  <Link#6>      a4:83:e7:11:22:33    999     0      99999      999     0      99999     0
en1        1500  <Link#7>                            50     0       1000       40     0        500     0
utun0      1380  <Link#10>                          100     0      50000      100     0      50000     0
awdl0*     1500  <Link#11>     aa:bb:cc:dd:ee:ff    100     0      40000      100     0      40000     0
";
        assert_eq!(
            parse_macos_netstat_ibn(sample),
            (Some(12345 + 1000), Some(6789 + 500))
        );
    }
}



