//! Pure-Rust RFC 959 FTP client implementation with passive-mode (`PASV`) endpoint parsing
//! and dual POSIX / network-switch directory listing support.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream, ToSocketAddrs};
use std::time::Duration;

use super::parsers::{parse_ls_output, parse_switch_dir_output};
use super::RemoteDirectoryResult;

/// Parses an RFC 959 `227 Entering Passive Mode (h1,h2,h3,h4,p1,p2)` response into a
/// validated `SocketAddr`, safely falling back to `fallback_ip` when a NAT/firewalled server
/// advertises a loopback or unspecified address (`127.0.0.1` / `0.0.0.0`).
pub(crate) fn parse_pasv_endpoint(resp: &str, fallback_ip: IpAddr) -> Result<SocketAddr, String> {
    let open_paren = resp.find('(').ok_or("Invalid PASV response format")?;
    let close_paren = resp.rfind(')').ok_or("Invalid PASV response format")?;
    if close_paren <= open_paren {
        return Err("Invalid PASV response format".to_string());
    }
    let inner = &resp[open_paren + 1..close_paren];
    let nums: Result<Vec<u16>, _> = inner.split(',').map(|s| s.trim().parse::<u16>()).collect();
    let nums = nums.map_err(|_| "Failed to parse PASV numbers")?;

    if nums.len() != 6 || nums.iter().any(|&n| n > 255) {
        return Err("Invalid octets in PASV response".to_string());
    }

    let port = (nums[4] << 8) + nums[5];
    let mut ip = IpAddr::V4(Ipv4Addr::new(
        nums[0] as u8,
        nums[1] as u8,
        nums[2] as u8,
        nums[3] as u8,
    ));

    // If server returns local 127.0.0.1 or 0.0.0.0, use the control connection's remote IP
    if ip.is_loopback() || ip.is_unspecified() {
        ip = fallback_ip;
    }

    Ok(SocketAddr::new(ip, port))
}

pub struct SimpleFtpClient {
    stream: TcpStream,
    peer_addr: SocketAddr,
}

impl SimpleFtpClient {
    pub fn connect(host: &str, port: u16, user: Option<&str>, pass: Option<&str>) -> Result<Self, String> {
        let addr_str = format!("{}:{}", host, port);
        let socket_addrs: Vec<SocketAddr> = addr_str
            .to_socket_addrs()
            .map_err(|e| format!("Failed to resolve FTP host [{}]: {}", addr_str, e))?
            .collect();

        if socket_addrs.is_empty() {
            return Err(format!("Host could not be resolved: {}", host));
        }

        let stream = TcpStream::connect_timeout(&socket_addrs[0], Duration::from_secs(6))
            .map_err(|e| format!("Failed to connect to FTP server [{}]: {}", addr_str, e))?;

        stream
            .set_read_timeout(Some(Duration::from_secs(15)))
            .map_err(|e| format!("Failed to set read timeout: {}", e))?;
        stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| format!("Failed to set write timeout: {}", e))?;

        let mut client = Self {
            stream,
            peer_addr: socket_addrs[0],
        };

        // Read banner (220)
        let (code, banner) = client.read_response()?;
        if code != 220 {
            return Err(format!("FTP banner error (code {}): {}", code, banner));
        }

        // Login
        let u = user.unwrap_or("anonymous");
        let (user_code, user_resp) = client.send_cmd(&format!("USER {}", u))?;
        if user_code == 331 {
            let p = pass.unwrap_or("anonymous@aiterminal.com");
            let (pass_code, pass_resp) = client.send_cmd(&format!("PASS {}", p))?;
            if pass_code != 230 {
                return Err(format!("FTP authentication failed: {}", pass_resp));
            }
        } else if user_code != 230 {
            return Err(format!("FTP USER command rejected: {}", user_resp));
        }

        // Set binary transfer mode
        let (type_code, _) = client.send_cmd("TYPE I")?;
        if type_code != 200 {
            return Err("Failed to set binary transfer mode (TYPE I)".to_string());
        }

        Ok(client)
    }

    pub fn read_response(&mut self) -> Result<(u32, String), String> {
        let mut reader = BufReader::new(&mut self.stream);
        let mut full_output = String::new();

        loop {
            let mut line = String::new();
            let bytes_read = reader
                .read_line(&mut line)
                .map_err(|e| format!("FTP read error: {}", e))?;

            if bytes_read == 0 {
                return Err("FTP server closed connection unexpectedly".to_string());
            }

            full_output.push_str(&line);

            // Multiline response ends with 3 digits followed by a space
            if line.len() >= 4 {
                let code_part = &line[..3];
                let delim = line.as_bytes()[3];
                if code_part.chars().all(|c| c.is_ascii_digit()) && delim == b' ' {
                    let code: u32 = code_part.parse().unwrap_or(0);
                    return Ok((code, full_output.trim().to_string()));
                }
            }
        }
    }

    pub fn send_cmd(&mut self, cmd: &str) -> Result<(u32, String), String> {
        let payload = format!("{}\r\n", cmd);
        self.stream
            .write_all(payload.as_bytes())
            .map_err(|e| format!("FTP write command error: {}", e))?;
        self.read_response()
    }

    pub fn pwd(&mut self) -> Result<String, String> {
        let (code, resp) = self.send_cmd("PWD")?;
        if code != 257 {
            return Err(format!("PWD failed: {}", resp));
        }
        if let Some(start) = resp.find('"') {
            if let Some(end) = resp[start + 1..].find('"') {
                return Ok(resp[start + 1..start + 1 + end].to_string());
            }
        }
        Ok("/".to_string())
    }

    pub fn cwd(&mut self, path: &str) -> Result<(), String> {
        let (code, resp) = self.send_cmd(&format!("CWD {}", path))?;
        if code != 250 {
            return Err(format!("CWD failed: {}", resp));
        }
        Ok(())
    }

    pub fn open_pasv_data_stream(&mut self) -> Result<TcpStream, String> {
        let (code, resp) = self.send_cmd("PASV")?;
        if code != 227 {
            return Err(format!("PASV failed (code {}): {}", code, resp));
        }

        let data_addr = parse_pasv_endpoint(&resp, self.peer_addr.ip())?;
        let data_stream = TcpStream::connect_timeout(&data_addr, Duration::from_secs(6))
            .map_err(|e| format!("Failed to open PASV data channel [{}]: {}", data_addr, e))?;

        data_stream
            .set_read_timeout(Some(Duration::from_secs(15)))
            .map_err(|e| format!("Failed to set data read timeout: {}", e))?;
        data_stream
            .set_write_timeout(Some(Duration::from_secs(10)))
            .map_err(|e| format!("Failed to set data write timeout: {}", e))?;

        Ok(data_stream)
    }

    pub fn list(&mut self, path: &str) -> Result<RemoteDirectoryResult, String> {
        let mut data_stream = self.open_pasv_data_stream()?;
        let target_path = if path.trim().is_empty() { "." } else { path.trim() };

        let (code, _) = self.send_cmd(&format!("LIST -la {}", target_path))?;
        if code != 150 && code != 125 {
            // Network switch FTP servers (H3C/Huawei/Cisco) often reject POSIX flags like `-la`
            drop(data_stream);
            data_stream = self.open_pasv_data_stream()?;
            let fallback_cmd = if target_path == "." || target_path == "~" || target_path == "/" {
                "LIST".to_string()
            } else {
                format!("LIST {}", target_path)
            };
            let (c2, r2) = self.send_cmd(&fallback_cmd)?;
            if c2 != 150 && c2 != 125 {
                return Err(format!("LIST command rejected (code {}): {}", c2, r2));
            }
        }

        let mut data = Vec::new();
        let mut buf = [0u8; 4096];
        loop {
            match data_stream.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => data.extend_from_slice(&buf[..n]),
                Err(e) => return Err(format!("Error reading FTP data: {}", e)),
            }
        }
        drop(data_stream);

        // Read 226 Transfer complete from control connection
        let (complete_code, complete_resp) = self.read_response()?;
        if complete_code != 226 && complete_code != 250 {
            return Err(format!("FTP transfer not complete: {}", complete_resp));
        }

        let raw_list = String::from_utf8_lossy(&data).to_string();
        let pwd = self.pwd().unwrap_or_else(|_| target_path.to_string());
        let mut items = parse_ls_output(&raw_list, &pwd);
        let mut current_path = pwd.clone();
        if items.is_empty() {
            let (sw_dir, sw_items) = parse_switch_dir_output(&raw_list, &pwd);
            if !sw_items.is_empty() {
                current_path = sw_dir;
                items = sw_items;
            }
        }
        Ok(RemoteDirectoryResult {
            current_path,
            items,
        })
    }

    pub fn delete(&mut self, path: &str, is_dir: bool) -> Result<(), String> {
        let cmd = if is_dir {
            format!("RMD {}", path)
        } else {
            format!("DELE {}", path)
        };
        let (code, resp) = self.send_cmd(&cmd)?;
        if code != 250 {
            return Err(format!("Delete failed: {}", resp));
        }
        Ok(())
    }

    pub fn mkdir(&mut self, path: &str) -> Result<(), String> {
        let (code, resp) = self.send_cmd(&format!("MKD {}", path))?;
        if code != 257 && code != 250 {
            return Err(format!("MKD failed: {}", resp));
        }
        Ok(())
    }

    pub fn rename(&mut self, old_path: &str, new_path: &str) -> Result<(), String> {
        let (c1, r1) = self.send_cmd(&format!("RNFR {}", old_path))?;
        if c1 != 350 {
            return Err(format!("RNFR failed: {}", r1));
        }
        let (c2, r2) = self.send_cmd(&format!("RNTO {}", new_path))?;
        if c2 != 250 {
            return Err(format!("RNTO failed: {}", r2));
        }
        Ok(())
    }
}

#[cfg(test)]
mod ftp_tests {
    use super::*;

    #[test]
    fn parse_pasv_endpoint_handles_valid_loopback_and_malformed_inputs() {
        let peer = IpAddr::V4(Ipv4Addr::new(10, 0, 2, 200));

        let addr = parse_pasv_endpoint("227 Entering Passive Mode (192,168,1,50,195,149).", peer)
            .expect("valid PASV");
        assert_eq!(addr, SocketAddr::new(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 50)), (195 << 8) + 149));

        // Loopback or 0.0.0.0 falls back to control peer IP
        let nat = parse_pasv_endpoint("227 Entering Passive Mode (127,0,0,1,20,10)", peer)
            .expect("loopback NAT fallback");
        assert_eq!(nat, SocketAddr::new(peer, (20 << 8) + 10));

        let zero = parse_pasv_endpoint("227 Entering Passive Mode (0,0,0,0,1,2)", peer)
            .expect("unspecified fallback");
        assert_eq!(zero, SocketAddr::new(peer, 258));

        // Reversed parens and out-of-range octets must return Err without panicking
        assert!(parse_pasv_endpoint("227 )malformed(", peer).is_err());
        assert!(parse_pasv_endpoint("227 (300,0,0,1,1,2)", peer).is_err());
        assert!(parse_pasv_endpoint("227 (1,2,3)", peer).is_err());
    }
}
