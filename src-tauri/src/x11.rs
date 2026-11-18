use base64::Engine;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, State};

// ============================================================================
// Global Active X11 Display State (Shared with SSH -X / -Y Forwarding)
// ============================================================================

static ACTIVE_X11_DISPLAY: OnceLock<Mutex<Option<String>>> = OnceLock::new();

fn global_x11_display() -> &'static Mutex<Option<String>> {
    ACTIVE_X11_DISPLAY.get_or_init(|| Mutex::new(None))
}

pub fn get_active_x11_display_env() -> Option<String> {
    global_x11_display()
        .lock()
        .ok()
        .and_then(|g| g.clone())
}

fn set_active_x11_display_env(val: Option<String>) {
    if let Ok(mut g) = global_x11_display().lock() {
        *g = val;
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct X11WindowSummary {
    pub id: u32,
    pub title: String,
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
    pub mapped: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct X11ServerStatus {
    pub running: bool,
    pub mode: String, // "embedded" | "external" | "stopped"
    pub display_num: u16,
    pub display_env: String,
    pub listen_port: u16,
    pub screen_width: u16,
    pub screen_height: u16,
    pub connected_clients: usize,
    pub windows: Vec<X11WindowSummary>,
    pub external_servers: Vec<String>,
    pub external_client_used: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct X11FramePayload {
    pub width: u16,
    pub height: u16,
    pub rgba_base64: String,
    pub windows: Vec<X11WindowSummary>,
    pub connected_clients: usize,
}

// ============================================================================
// Pure-Rust Embedded X11R6 Core Protocol Server Structures
// ============================================================================

const ROOT_WINDOW_ID: u32 = 0x0000_0020;
const ROOT_VISUAL_24: u32 = 0x0000_0021;
const ROOT_VISUAL_32: u32 = 0x0000_0022;
const DEFAULT_COLORMAP_ID: u32 = 0x0000_0023;
const BIGREQ_MAJOR_OPCODE: u8 = 133;
const TITLEBAR_H: i32 = 24;

#[derive(Clone)]
struct X11Drawable {
    id: u32,
    parent: u32,
    is_pixmap: bool,
    x: i16,
    y: i16,
    width: u16,
    height: u16,
    depth: u8,
    mapped: bool,
    override_redirect: bool,
    bg_pixel: u32,
    event_mask: u32,
    title: String,
    owner_client: usize,
    pixels: Vec<u8>, // RGBA32 (width * height * 4)
    properties: HashMap<u32, (u32, u8, Vec<u8>)>, // atom -> (type_atom, format_bits, data)
}

impl X11Drawable {
    fn new_window(
        id: u32,
        parent: u32,
        x: i16,
        y: i16,
        w: u16,
        h: u16,
        depth: u8,
        owner_client: usize,
        bg_pixel: u32,
    ) -> Self {
        let width = w.max(1);
        let height = h.max(1);
        let (r, g, b) = pixel_to_rgb(bg_pixel);
        let mut pixels = vec![0u8; (width as usize) * (height as usize) * 4];
        for chunk in pixels.chunks_exact_mut(4) {
            chunk[0] = r;
            chunk[1] = g;
            chunk[2] = b;
            chunk[3] = 255;
        }
        Self {
            id,
            parent,
            is_pixmap: false,
            x,
            y,
            width,
            height,
            depth,
            mapped: false,
            override_redirect: false,
            bg_pixel,
            event_mask: 0,
            title: format!("X11 Window 0x{:X}", id),
            owner_client,
            pixels,
            properties: HashMap::new(),
        }
    }

    fn new_pixmap(id: u32, w: u16, h: u16, depth: u8, owner_client: usize) -> Self {
        let width = w.max(1);
        let height = h.max(1);
        Self {
            id,
            parent: 0,
            is_pixmap: true,
            x: 0,
            y: 0,
            width,
            height,
            depth,
            mapped: false,
            override_redirect: false,
            bg_pixel: 0x0000_0000,
            event_mask: 0,
            title: String::new(),
            owner_client,
            pixels: vec![0u8; (width as usize) * (height as usize) * 4],
            properties: HashMap::new(),
        }
    }

    fn resize(&mut self, new_w: u16, new_h: u16) {
        let nw = new_w.max(1);
        let nh = new_h.max(1);
        if nw == self.width && nh == self.height {
            return;
        }
        let (r, g, b) = pixel_to_rgb(self.bg_pixel);
        let mut next = vec![0u8; (nw as usize) * (nh as usize) * 4];
        for chunk in next.chunks_exact_mut(4) {
            chunk[0] = r;
            chunk[1] = g;
            chunk[2] = b;
            chunk[3] = 255;
        }
        let copy_w = self.width.min(nw) as usize;
        let copy_h = self.height.min(nh) as usize;
        for row in 0..copy_h {
            let src_off = row * (self.width as usize) * 4;
            let dst_off = row * (nw as usize) * 4;
            let len = copy_w * 4;
            next[dst_off..dst_off + len].copy_from_slice(&self.pixels[src_off..src_off + len]);
        }
        self.width = nw;
        self.height = nh;
        self.pixels = next;
    }

    fn clear_rect(&mut self, rx: i32, ry: i32, rw: i32, rh: i32) {
        let (r, g, b) = pixel_to_rgb(self.bg_pixel);
        fill_rgba_rect(&mut self.pixels, self.width as i32, self.height as i32, rx, ry, rw, rh, (r, g, b, 255));
    }
}

#[derive(Clone)]
struct X11GraphicsContext {
    fg_pixel: u32,
    bg_pixel: u32,
}

struct X11ClientConn {
    big_endian: bool,
    stream: TcpStream,
}

impl X11ClientConn {
    fn send_packet(&mut self, bytes: &[u8]) {
        let _ = self.stream.write_all(bytes);
        let _ = self.stream.flush();
    }
}

struct X11World {
    screen_w: u16,
    screen_h: u16,
    drawables: HashMap<u32, X11Drawable>,
    window_z_order: Vec<u32>,
    gcs: HashMap<u32, X11GraphicsContext>,
    atoms_by_name: HashMap<String, u32>,
    atoms_by_id: HashMap<u32, String>,
    next_atom: u32,
    clients: HashMap<usize, X11ClientConn>,
    focused_window: u32,
    pointer_x: i16,
    pointer_y: i16,
    button_mask: u16,
    dragging_win: Option<(u32, i16, i16)>, // (win_id, offset_x, offset_y)
    dirty: bool,
}

impl X11World {
    fn new(screen_w: u16, screen_h: u16) -> Self {
        let mut drawables = HashMap::new();
        let mut root = X11Drawable::new_window(
            ROOT_WINDOW_ID,
            0,
            0,
            0,
            screen_w,
            screen_h,
            24,
            0,
            0x000F_172A,
        );
        root.mapped = true;
        root.title = "AITerminal X11 Root".to_string();
        drawables.insert(ROOT_WINDOW_ID, root);

        let mut atoms_by_name = HashMap::new();
        let mut atoms_by_id = HashMap::new();
        // Pre-seed X11 core predefined atoms (1..68) + common ICCCM/EWMH atoms
        let predefined = [
            (1, "PRIMARY"),
            (2, "SECONDARY"),
            (4, "ATOM"),
            (5, "BITMAP"),
            (6, "CARDINAL"),
            (19, "INTEGER"),
            (20, "PIXMAP"),
            (21, "POINT"),
            (22, "RECTANGLE"),
            (23, "RESOURCE_MANAGER"),
            (31, "STRING"),
            (33, "WINDOW"),
            (34, "WM_COMMAND"),
            (35, "WM_HINTS"),
            (36, "WM_CLIENT_MACHINE"),
            (37, "WM_ICON_NAME"),
            (39, "WM_NAME"),
            (40, "WM_NORMAL_HINTS"),
            (67, "WM_CLASS"),
            (68, "WM_TRANSIENT_FOR"),
            (69, "UTF8_STRING"),
            (70, "WM_PROTOCOLS"),
            (71, "WM_DELETE_WINDOW"),
            (72, "WM_TAKE_FOCUS"),
            (73, "_NET_WM_NAME"),
            (74, "_NET_WM_STATE"),
            (75, "CLIPBOARD"),
        ];
        for (id, name) in predefined {
            atoms_by_name.insert(name.to_string(), id);
            atoms_by_id.insert(id, name.to_string());
        }

        Self {
            screen_w,
            screen_h,
            drawables,
            window_z_order: Vec::new(),
            gcs: HashMap::new(),
            atoms_by_name,
            atoms_by_id,
            next_atom: 100,
            clients: HashMap::new(),
            focused_window: ROOT_WINDOW_ID,
            pointer_x: (screen_w / 2) as i16,
            pointer_y: (screen_h / 2) as i16,
            button_mask: 0,
            dragging_win: None,
            dirty: true,
        }
    }

    fn intern_atom(&mut self, name: &str, only_if_exists: bool) -> u32 {
        if let Some(&id) = self.atoms_by_name.get(name) {
            return id;
        }
        if only_if_exists {
            return 0;
        }
        let id = self.next_atom;
        self.next_atom += 1;
        self.atoms_by_name.insert(name.to_string(), id);
        self.atoms_by_id.insert(id, name.to_string());
        id
    }

    fn window_abs_origin(&self, mut id: u32) -> (i32, i32) {
        let mut ax = 0i32;
        let mut ay = 0i32;
        let mut guard = 0;
        while id != 0 && id != ROOT_WINDOW_ID && guard < 16 {
            if let Some(w) = self.drawables.get(&id) {
                ax += w.x as i32;
                ay += w.y as i32;
                if w.parent == ROOT_WINDOW_ID && !w.override_redirect {
                    ay += TITLEBAR_H;
                }
                id = w.parent;
            } else {
                break;
            }
            guard += 1;
        }
        (ax, ay)
    }

    fn summaries(&self) -> Vec<X11WindowSummary> {
        self.window_z_order
            .iter()
            .filter_map(|wid| {
                let d = self.drawables.get(wid)?;
                if d.parent == ROOT_WINDOW_ID && !d.is_pixmap {
                    Some(X11WindowSummary {
                        id: d.id,
                        title: d.title.clone(),
                        x: d.x,
                        y: d.y,
                        width: d.width,
                        height: d.height,
                        mapped: d.mapped,
                    })
                } else {
                    None
                }
            })
            .collect()
    }

    fn composite_screen(&self) -> Vec<u8> {
        let sw = self.screen_w as i32;
        let sh = self.screen_h as i32;
        let mut canvas = vec![0u8; (sw * sh * 4) as usize];

        // Subtle dark slate grid background for X11 Root Display
        for y in 0..sh {
            for x in 0..sw {
                let off = ((y * sw + x) * 4) as usize;
                let is_dot = (x % 28 == 0) && (y % 28 == 0);
                if is_dot {
                    canvas[off] = 35;
                    canvas[off + 1] = 48;
                    canvas[off + 2] = 74;
                } else {
                    canvas[off] = 12;
                    canvas[off + 1] = 18;
                    canvas[off + 2] = 32;
                }
                canvas[off + 3] = 255;
            }
        }

        // Composite mapped top-level windows in Z-order + their mapped child subwindows
        for &top_id in &self.window_z_order {
            let Some(top) = self.drawables.get(&top_id) else {
                continue;
            };
            if !top.mapped || top.parent != ROOT_WINDOW_ID || top.is_pixmap {
                continue;
            }

            let wx = top.x as i32;
            let wy = top.y as i32;
            let ww = top.width as i32;
            let wh = top.height as i32;
            let has_decor = !top.override_redirect;
            let content_y = if has_decor { wy + TITLEBAR_H } else { wy };

            if has_decor {
                // Window outer border & shadow
                let is_focused = self.focused_window == top_id;
                let border_col = if is_focused {
                    (99, 102, 241, 255)
                } else {
                    (51, 65, 85, 255)
                };
                fill_rgba_rect(
                    &mut canvas,
                    sw,
                    sh,
                    wx - 1,
                    wy - 1,
                    ww + 2,
                    wh + TITLEBAR_H + 2,
                    border_col,
                );
                // Titlebar fill
                let tb_col = if is_focused {
                    (30, 41, 69, 255)
                } else {
                    (19, 27, 46, 255)
                };
                fill_rgba_rect(&mut canvas, sw, sh, wx, wy, ww, TITLEBAR_H, tb_col);
                // Close button [x] on right side of titlebar
                fill_rgba_rect(&mut canvas, sw, sh, wx + ww - 20, wy + 4, 16, 16, (190, 45, 65, 255));
                draw_ascii_text(&mut canvas, sw, sh, wx + ww - 15, wy + 6, "x", (255, 255, 255));
                // Title text
                let title_clip: String = top.title.chars().take(((ww - 32).max(0) / 7) as usize).collect();
                draw_ascii_text(&mut canvas, sw, sh, wx + 8, wy + 6, &title_clip, (226, 232, 240));
            }

            // Blit top window content
            blit_rgba(&mut canvas, sw, sh, wx, content_y, &top.pixels, ww, wh);

            // Blit mapped child subwindows recursively
            self.composite_children(&mut canvas, sw, sh, top_id, wx, content_y);
        }

        canvas
    }

    fn composite_children(&self, canvas: &mut [u8], sw: i32, sh: i32, parent_id: u32, px: i32, py: i32) {
        for &cid in &self.window_z_order {
            if let Some(ch) = self.drawables.get(&cid) {
                if ch.parent == parent_id && ch.mapped && !ch.is_pixmap {
                    let cx = px + ch.x as i32;
                    let cy = py + ch.y as i32;
                    blit_rgba(canvas, sw, sh, cx, cy, &ch.pixels, ch.width as i32, ch.height as i32);
                    self.composite_children(canvas, sw, sh, cid, cx, cy);
                }
            }
        }
    }

    fn send_expose(&mut self, win_id: u32, w: u16, h: u16) {
        let Some((client_id, mask)) = self
            .drawables
            .get(&win_id)
            .map(|d| (d.owner_client, d.event_mask))
        else {
            return;
        };
        // ExposureMask = 1 << 15 (0x8000); send even if mask is unset for classic Xlib apps expecting initial draw
        let _ = mask;
        if let Some(conn) = self.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = 12; // Expose event code
            write_u16(&mut ev[2..4], 1, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            write_u16(&mut ev[8..10], 0, conn.big_endian);
            write_u16(&mut ev[10..12], 0, conn.big_endian);
            write_u16(&mut ev[12..14], w, conn.big_endian);
            write_u16(&mut ev[14..16], h, conn.big_endian);
            write_u16(&mut ev[16..18], 0, conn.big_endian);
            conn.send_packet(&ev);
        }
    }

    fn send_map_notify(&mut self, win_id: u32) {
        let Some((client_id, override_redir)) = self
            .drawables
            .get(&win_id)
            .map(|d| (d.owner_client, d.override_redirect))
        else {
            return;
        };
        if let Some(conn) = self.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = 19; // MapNotify
            write_u16(&mut ev[2..4], 1, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            write_u32(&mut ev[8..12], win_id, conn.big_endian);
            ev[12] = if override_redir { 1 } else { 0 };
            conn.send_packet(&ev);
        }
    }

    fn send_configure_notify(&mut self, win_id: u32) {
        let Some(d) = self.drawables.get(&win_id).cloned() else {
            return;
        };
        if let Some(conn) = self.clients.get_mut(&d.owner_client) {
            let mut ev = [0u8; 32];
            ev[0] = 22; // ConfigureNotify
            write_u16(&mut ev[2..4], 1, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            write_u32(&mut ev[8..12], win_id, conn.big_endian);
            write_u32(&mut ev[12..16], 0, conn.big_endian);
            write_i16(&mut ev[16..18], d.x, conn.big_endian);
            write_i16(&mut ev[18..20], d.y, conn.big_endian);
            write_u16(&mut ev[20..22], d.width, conn.big_endian);
            write_u16(&mut ev[22..24], d.height, conn.big_endian);
            write_u16(&mut ev[24..26], 0, conn.big_endian);
            ev[26] = if d.override_redirect { 1 } else { 0 };
            conn.send_packet(&ev);
        }
    }

    fn close_window_gracefully(&mut self, win_id: u32) {
        let wm_protocols = self.intern_atom("WM_PROTOCOLS", false);
        let wm_delete = self.intern_atom("WM_DELETE_WINDOW", false);
        if let Some(d) = self.drawables.get(&win_id).cloned() {
            let supports_delete = d
                .properties
                .get(&wm_protocols)
                .map(|(_, _, raw)| {
                    raw.chunks_exact(4).any(|c| {
                        u32::from_le_bytes([c[0], c[1], c[2], c[3]]) == wm_delete
                            || u32::from_be_bytes([c[0], c[1], c[2], c[3]]) == wm_delete
                    })
                })
                .unwrap_or(false);

            if supports_delete {
                if let Some(conn) = self.clients.get_mut(&d.owner_client) {
                    let mut ev = [0u8; 32];
                    ev[0] = 33 | 0x80; // ClientMessage (synthetic)
                    ev[1] = 32; // format = 32
                    write_u16(&mut ev[2..4], 1, conn.big_endian);
                    write_u32(&mut ev[4..8], win_id, conn.big_endian);
                    write_u32(&mut ev[8..12], wm_protocols, conn.big_endian);
                    write_u32(&mut ev[12..16], wm_delete, conn.big_endian);
                    conn.send_packet(&ev);
                    return;
                }
            }
            if let Some(w) = self.drawables.get_mut(&win_id) {
                w.mapped = false;
            }
            self.dirty = true;
        }
    }

    fn hit_test_window(&self, sx: i32, sy: i32) -> Option<(u32, i32, i32, bool, bool)> {
        // Returns (target_win_id, local_x, local_y, on_titlebar, on_close_btn)
        for &top_id in self.window_z_order.iter().rev() {
            let Some(top) = self.drawables.get(&top_id) else {
                continue;
            };
            if !top.mapped || top.parent != ROOT_WINDOW_ID || top.is_pixmap {
                continue;
            }
            let wx = top.x as i32;
            let wy = top.y as i32;
            let ww = top.width as i32;
            let wh = top.height as i32;
            let has_decor = !top.override_redirect;
            let total_h = if has_decor { wh + TITLEBAR_H } else { wh };

            if sx >= wx && sx < wx + ww && sy >= wy && sy < wy + total_h {
                if has_decor && sy < wy + TITLEBAR_H {
                    let on_close = sx >= wx + ww - 22 && sx <= wx + ww - 4;
                    return Some((top_id, sx - wx, 0, true, on_close));
                }
                let cy = if has_decor { sy - (wy + TITLEBAR_H) } else { sy - wy };
                let cx = sx - wx;
                // Check child subwindows in reverse Z-order
                if let Some((child_id, lx, ly)) = self.hit_test_child(top_id, cx, cy) {
                    return Some((child_id, lx, ly, false, false));
                }
                return Some((top_id, cx, cy, false, false));
            }
        }
        None
    }

    fn hit_test_child(&self, parent_id: u32, px: i32, py: i32) -> Option<(u32, i32, i32)> {
        for &cid in self.window_z_order.iter().rev() {
            if let Some(ch) = self.drawables.get(&cid) {
                if ch.parent == parent_id && ch.mapped && !ch.is_pixmap {
                    let x0 = ch.x as i32;
                    let y0 = ch.y as i32;
                    let cw = ch.width as i32;
                    let ch_h = ch.height as i32;
                    if px >= x0 && px < x0 + cw && py >= y0 && py < y0 + ch_h {
                        let lx = px - x0;
                        let ly = py - y0;
                        if let Some(deep) = self.hit_test_child(cid, lx, ly) {
                            return Some(deep);
                        }
                        return Some((cid, lx, ly));
                    }
                }
            }
        }
        None
    }

    fn remove_client(&mut self, client_id: usize) {
        self.clients.remove(&client_id);
        let dead_ids: Vec<u32> = self
            .drawables
            .values()
            .filter(|d| d.id != ROOT_WINDOW_ID && d.owner_client == client_id)
            .map(|d| d.id)
            .collect();
        for id in dead_ids {
            self.drawables.remove(&id);
            self.window_z_order.retain(|&w| w != id);
        }
        self.dirty = true;
    }
}

// ============================================================================
// Byte & Rasterizer Helpers
// ============================================================================

fn read_u16(b: &[u8], be: bool) -> u16 {
    if b.len() < 2 {
        return 0;
    }
    if be {
        u16::from_be_bytes([b[0], b[1]])
    } else {
        u16::from_le_bytes([b[0], b[1]])
    }
}

fn read_i16(b: &[u8], be: bool) -> i16 {
    read_u16(b, be) as i16
}

fn read_u32(b: &[u8], be: bool) -> u32 {
    if b.len() < 4 {
        return 0;
    }
    if be {
        u32::from_be_bytes([b[0], b[1], b[2], b[3]])
    } else {
        u32::from_le_bytes([b[0], b[1], b[2], b[3]])
    }
}

fn write_u16(dst: &mut [u8], v: u16, be: bool) {
    let bytes = if be { v.to_be_bytes() } else { v.to_le_bytes() };
    dst[..2].copy_from_slice(&bytes);
}

fn write_i16(dst: &mut [u8], v: i16, be: bool) {
    write_u16(dst, v as u16, be);
}

fn write_u32(dst: &mut [u8], v: u32, be: bool) {
    let bytes = if be { v.to_be_bytes() } else { v.to_le_bytes() };
    dst[..4].copy_from_slice(&bytes);
}

fn pixel_to_rgb(pixel: u32) -> (u8, u8, u8) {
    (((pixel >> 16) & 0xFF) as u8, ((pixel >> 8) & 0xFF) as u8, (pixel & 0xFF) as u8)
}

fn put_rgba_px(buf: &mut [u8], bw: i32, bh: i32, x: i32, y: i32, col: (u8, u8, u8, u8)) {
    if x < 0 || y < 0 || x >= bw || y >= bh {
        return;
    }
    let off = ((y * bw + x) * 4) as usize;
    buf[off] = col.0;
    buf[off + 1] = col.1;
    buf[off + 2] = col.2;
    buf[off + 3] = col.3;
}

fn fill_rgba_rect(
    buf: &mut [u8],
    bw: i32,
    bh: i32,
    rx: i32,
    ry: i32,
    rw: i32,
    rh: i32,
    col: (u8, u8, u8, u8),
) {
    let x0 = rx.max(0);
    let y0 = ry.max(0);
    let x1 = (rx + rw).min(bw);
    let y1 = (ry + rh).min(bh);
    for y in y0..y1 {
        for x in x0..x1 {
            let off = ((y * bw + x) * 4) as usize;
            buf[off] = col.0;
            buf[off + 1] = col.1;
            buf[off + 2] = col.2;
            buf[off + 3] = col.3;
        }
    }
}

fn draw_line_rgba(
    buf: &mut [u8],
    bw: i32,
    bh: i32,
    mut x0: i32,
    mut y0: i32,
    x1: i32,
    y1: i32,
    col: (u8, u8, u8, u8),
) {
    let dx = (x1 - x0).abs();
    let sx = if x0 < x1 { 1 } else { -1 };
    let dy = -(y1 - y0).abs();
    let sy = if y0 < y1 { 1 } else { -1 };
    let mut err = dx + dy;
    let mut steps = 0;
    while steps < 8192 {
        put_rgba_px(buf, bw, bh, x0, y0, col);
        if x0 == x1 && y0 == y1 {
            break;
        }
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x0 += sx;
        }
        if e2 <= dx {
            err += dx;
            y0 += sy;
        }
        steps += 1;
    }
}

fn fill_ellipse_rgba(
    buf: &mut [u8],
    bw: i32,
    bh: i32,
    rx: i32,
    ry: i32,
    rw: i32,
    rh: i32,
    col: (u8, u8, u8, u8),
) {
    if rw <= 0 || rh <= 0 {
        return;
    }
    let cx = rx as f64 + (rw as f64) * 0.5;
    let cy = ry as f64 + (rh as f64) * 0.5;
    let a = (rw as f64 * 0.5).max(0.5);
    let b = (rh as f64 * 0.5).max(0.5);
    for y in ry.max(0)..(ry + rh).min(bh) {
        let ny = (y as f64 + 0.5 - cy) / b;
        for x in rx.max(0)..(rx + rw).min(bw) {
            let nx = (x as f64 + 0.5 - cx) / a;
            if nx * nx + ny * ny <= 1.0 {
                put_rgba_px(buf, bw, bh, x, y, col);
            }
        }
    }
}

fn fill_polygon_rgba(
    buf: &mut [u8],
    bw: i32,
    bh: i32,
    pts: &[(i32, i32)],
    col: (u8, u8, u8, u8),
) {
    if pts.len() < 3 {
        return;
    }
    let min_y = pts.iter().map(|p| p.1).min().unwrap_or(0).max(0);
    let max_y = pts.iter().map(|p| p.1).max().unwrap_or(0).min(bh - 1);
    let mut nodes = Vec::with_capacity(pts.len());
    for y in min_y..=max_y {
        nodes.clear();
        let mut j = pts.len() - 1;
        for i in 0..pts.len() {
            let (xi, yi) = pts[i];
            let (xj, yj) = pts[j];
            if (yi < y && yj >= y) || (yj < y && yi >= y) {
                let dy = (yj - yi) as f64;
                if dy.abs() > 0.0001 {
                    let x_int = xi as f64 + ((y - yi) as f64 / dy) * ((xj - xi) as f64);
                    nodes.push(x_int as i32);
                }
            }
            j = i;
        }
        nodes.sort_unstable();
        for pair in nodes.chunks_exact(2) {
            for x in pair[0].max(0)..=pair[1].min(bw - 1) {
                put_rgba_px(buf, bw, bh, x, y, col);
            }
        }
    }
}

fn blit_rgba(dst: &mut [u8], dw: i32, dh: i32, dx: i32, dy: i32, src: &[u8], sw: i32, sh: i32) {
    for row in 0..sh {
        let ty = dy + row;
        if ty < 0 || ty >= dh {
            continue;
        }
        for col in 0..sw {
            let tx = dx + col;
            if tx < 0 || tx >= dw {
                continue;
            }
            let s_off = ((row * sw + col) * 4) as usize;
            let d_off = ((ty * dw + tx) * 4) as usize;
            if s_off + 4 <= src.len() && d_off + 4 <= dst.len() {
                dst[d_off..d_off + 4].copy_from_slice(&src[s_off..s_off + 4]);
            }
        }
    }
}

/// Compact 5x7 built-in ASCII glyph bitmap for X11 window titles and core PolyText8/ImageText8
fn glyph_5x7(ch: char) -> [u8; 7] {
    match ch {
        'A' | 'a' => [0x0E, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'B' | 'b' => [0x1E, 0x11, 0x11, 0x1E, 0x11, 0x11, 0x1E],
        'C' | 'c' => [0x0E, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0E],
        'D' | 'd' => [0x1C, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1C],
        'E' | 'e' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x1F],
        'F' | 'f' => [0x1F, 0x10, 0x10, 0x1E, 0x10, 0x10, 0x10],
        'G' | 'g' => [0x0E, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0F],
        'H' | 'h' => [0x11, 0x11, 0x11, 0x1F, 0x11, 0x11, 0x11],
        'I' | 'i' => [0x0E, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0E],
        'J' | 'j' => [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0C],
        'K' | 'k' => [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11],
        'L' | 'l' => [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1F],
        'M' | 'm' => [0x11, 0x1B, 0x15, 0x15, 0x11, 0x11, 0x11],
        'N' | 'n' => [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11],
        'O' | 'o' => [0x0E, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'P' | 'p' => [0x1E, 0x11, 0x11, 0x1E, 0x10, 0x10, 0x10],
        'Q' | 'q' => [0x0E, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0D],
        'R' | 'r' => [0x1E, 0x11, 0x11, 0x1E, 0x14, 0x12, 0x11],
        'S' | 's' => [0x0F, 0x10, 0x10, 0x0E, 0x01, 0x01, 0x1E],
        'T' | 't' => [0x1F, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04],
        'U' | 'u' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0E],
        'V' | 'v' => [0x11, 0x11, 0x11, 0x11, 0x11, 0x0A, 0x04],
        'W' | 'w' => [0x11, 0x11, 0x11, 0x15, 0x15, 0x1B, 0x11],
        'X' | 'x' => [0x11, 0x11, 0x0A, 0x04, 0x0A, 0x11, 0x11],
        'Y' | 'y' => [0x11, 0x11, 0x0A, 0x04, 0x04, 0x04, 0x04],
        'Z' | 'z' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1F],
        '0' => [0x0E, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0E],
        '1' => [0x04, 0x0C, 0x04, 0x04, 0x04, 0x04, 0x0E],
        '2' => [0x0E, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1F],
        '3' => [0x1F, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0E],
        '4' => [0x02, 0x06, 0x0A, 0x12, 0x1F, 0x02, 0x02],
        '5' => [0x1F, 0x10, 0x1E, 0x01, 0x01, 0x11, 0x0E],
        '6' => [0x06, 0x08, 0x10, 0x1E, 0x11, 0x11, 0x0E],
        '7' => [0x1F, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08],
        '8' => [0x0E, 0x11, 0x11, 0x0E, 0x11, 0x11, 0x0E],
        '9' => [0x0E, 0x11, 0x11, 0x0F, 0x01, 0x02, 0x0C],
        ':' => [0x00, 0x04, 0x04, 0x00, 0x04, 0x04, 0x00],
        '.' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x0C, 0x0C],
        '-' => [0x00, 0x00, 0x00, 0x1F, 0x00, 0x00, 0x00],
        '_' => [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x1F],
        '/' => [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10],
        ' ' => [0; 7],
        _ => [0x0E, 0x11, 0x02, 0x04, 0x04, 0x00, 0x04],
    }
}

fn draw_ascii_text(
    buf: &mut [u8],
    bw: i32,
    bh: i32,
    x: i32,
    y: i32,
    text: &str,
    rgb: (u8, u8, u8),
) {
    let mut cx = x;
    for ch in text.chars() {
        let rows = glyph_5x7(ch);
        for (ry, bits) in rows.iter().enumerate() {
            for rx in 0..5 {
                if (bits >> (4 - rx)) & 1 == 1 {
                    put_rgba_px(buf, bw, bh, cx + rx, y + ry as i32, (rgb.0, rgb.1, rgb.2, 255));
                }
            }
        }
        cx += 7;
    }
}

pub fn lookup_x11_named_color(name: &str) -> (u16, u16, u16, u32) {
    let n = name.trim().to_lowercase();
    let (r8, g8, b8): (u8, u8, u8) = if let Some(hex) = n.strip_prefix('#') {
        if hex.len() == 6 {
            let r = u8::from_str_radix(&hex[0..2], 16).unwrap_or(255);
            let g = u8::from_str_radix(&hex[2..4], 16).unwrap_or(255);
            let b = u8::from_str_radix(&hex[4..6], 16).unwrap_or(255);
            (r, g, b)
        } else {
            (200, 200, 200)
        }
    } else if let Some(rgb_spec) = n.strip_prefix("rgb:") {
        let parts: Vec<&str> = rgb_spec.split('/').collect();
        if parts.len() == 3 {
            let parse_c = |s: &str| -> u8 {
                let v = u16::from_str_radix(s, 16).unwrap_or(0);
                if s.len() <= 2 { v as u8 } else { (v >> 8) as u8 }
            };
            (parse_c(parts[0]), parse_c(parts[1]), parse_c(parts[2]))
        } else {
            (200, 200, 200)
        }
    } else {
        match n.as_str() {
            "black" | "grey0" | "gray0" => (0, 0, 0),
            "white" | "grey100" | "gray100" => (255, 255, 255),
            "red" | "red1" => (239, 68, 68),
            "green" | "green1" => (34, 197, 94),
            "blue" | "blue1" => (59, 130, 246),
            "yellow" => (250, 204, 21),
            "cyan" => (6, 182, 212),
            "magenta" => (217, 70, 239),
            "orange" => (249, 115, 22),
            "gray" | "grey" => (148, 163, 184),
            "lightgray" | "lightgrey" => (203, 213, 225),
            "darkgray" | "darkgrey" => (71, 85, 105),
            "steelblue" => (70, 130, 180),
            "navy" | "navyblue" => (15, 23, 42),
            _ => (226, 232, 240),
        }
    };
    let pixel = ((r8 as u32) << 16) | ((g8 as u32) << 8) | (b8 as u32);
    ((r8 as u16) * 257, (g8 as u16) * 257, (b8 as u16) * 257, pixel)
}

// ============================================================================
// X11 Connection Setup & Core Request Dispatcher
// ============================================================================

pub fn build_x11_setup_success_packet(
    big_endian: bool,
    resource_id_base: u32,
    screen_w: u16,
    screen_h: u16,
) -> Vec<u8> {
    let vendor = b"AITerminal Pure-Rust X11R6"; // 26 bytes -> pad to 28
    // Pixmap formats: 5 formats * 8 bytes = 40 bytes
    let formats: [(u8, u8, u8); 5] = [
        (1, 1, 32),
        (8, 8, 32),
        (16, 16, 32),
        (24, 32, 32),
        (32, 32, 32),
    ];

    // Screen + Depths:
    // Screen fixed header = 40 bytes
    // Depth 24 (8 bytes header + 1 VisualType 24 bytes = 32 bytes)
    // Depth 32 (8 bytes header + 1 VisualType 24 bytes = 32 bytes)
    // Depth 1  (8 bytes header + 0 Visuals = 8 bytes)
    let mut body = Vec::with_capacity(256);

    // 32-byte Additional Setup Header (after 8-byte prefix)
    let mut hdr = [0u8; 32];
    write_u32(&mut hdr[0..4], 11_000_000, big_endian); // release-number
    write_u32(&mut hdr[4..8], resource_id_base, big_endian);
    write_u32(&mut hdr[8..12], 0x001F_FFFF, big_endian); // resource-id-mask
    write_u32(&mut hdr[12..16], 256, big_endian); // motion-buffer-size
    write_u16(&mut hdr[16..18], vendor.len() as u16, big_endian);
    write_u16(&mut hdr[18..20], 65535, big_endian); // maximum-request-length
    hdr[20] = 1; // roots-len (1 screen)
    hdr[21] = formats.len() as u8;
    hdr[22] = 0; // image-byte-order: LSBFirst
    hdr[23] = 0; // bitmap-format-bit-order: LeastSignificant
    hdr[24] = 32; // bitmap-format-scanline-unit
    hdr[25] = 32; // bitmap-format-scanline-pad
    hdr[26] = 8; // min-keycode
    hdr[27] = 255; // max-keycode
    body.extend_from_slice(&hdr);

    // Vendor string + 4-byte pad
    body.extend_from_slice(vendor);
    while body.len() % 4 != 0 {
        body.push(0);
    }

    // Pixmap formats (8 bytes each)
    for (depth, bpp, pad) in formats {
        body.extend_from_slice(&[depth, bpp, pad, 0, 0, 0, 0, 0]);
    }

    // Screen structure (40 bytes)
    let mut scr = [0u8; 40];
    write_u32(&mut scr[0..4], ROOT_WINDOW_ID, big_endian);
    write_u32(&mut scr[4..8], DEFAULT_COLORMAP_ID, big_endian);
    write_u32(&mut scr[8..12], 0x00FF_FFFF, big_endian); // white-pixel
    write_u32(&mut scr[12..16], 0x0000_0000, big_endian); // black-pixel
    write_u32(&mut scr[16..20], 0, big_endian); // current-input-masks
    write_u16(&mut scr[20..22], screen_w, big_endian);
    write_u16(&mut scr[22..24], screen_h, big_endian);
    write_u16(&mut scr[24..26], (screen_w / 4).max(1), big_endian); // width-mm
    write_u16(&mut scr[26..28], (screen_h / 4).max(1), big_endian); // height-mm
    write_u16(&mut scr[28..30], 1, big_endian); // min-installed-maps
    write_u16(&mut scr[30..32], 1, big_endian); // max-installed-maps
    write_u32(&mut scr[32..36], ROOT_VISUAL_24, big_endian);
    scr[36] = 0; // backing-stores: Never
    scr[37] = 0; // save-unders
    scr[38] = 24; // root-depth
    scr[39] = 3; // allowed-depths-len (24, 32, 1)
    body.extend_from_slice(&scr);

    // Depth 24 + TrueColor Visual
    let mut d24 = [0u8; 8];
    d24[0] = 24;
    write_u16(&mut d24[2..4], 1, big_endian);
    body.extend_from_slice(&d24);
    let mut vis24 = [0u8; 24];
    write_u32(&mut vis24[0..4], ROOT_VISUAL_24, big_endian);
    vis24[4] = 4; // TrueColor
    vis24[5] = 8; // bits-per-rgb-value
    write_u16(&mut vis24[6..8], 256, big_endian);
    write_u32(&mut vis24[8..12], 0x00FF_0000, big_endian);
    write_u32(&mut vis24[12..16], 0x0000_FF00, big_endian);
    write_u32(&mut vis24[16..20], 0x0000_00FF, big_endian);
    body.extend_from_slice(&vis24);

    // Depth 32 + TrueColor Visual
    let mut d32 = [0u8; 8];
    d32[0] = 32;
    write_u16(&mut d32[2..4], 1, big_endian);
    body.extend_from_slice(&d32);
    let mut vis32 = [0u8; 24];
    write_u32(&mut vis32[0..4], ROOT_VISUAL_32, big_endian);
    vis32[4] = 4; // TrueColor
    vis32[5] = 8;
    write_u16(&mut vis32[6..8], 256, big_endian);
    write_u32(&mut vis32[8..12], 0x00FF_0000, big_endian);
    write_u32(&mut vis32[12..16], 0x0000_FF00, big_endian);
    write_u32(&mut vis32[16..20], 0x0000_00FF, big_endian);
    body.extend_from_slice(&vis32);

    // Depth 1 (0 visuals, for 1-bit bitmaps/stipples)
    let d1 = [1u8, 0, 0, 0, 0, 0, 0, 0];
    body.extend_from_slice(&d1);

    let words = (body.len() / 4) as u16;
    let mut pkt = vec![0u8; 8];
    pkt[0] = 1; // Success
    write_u16(&mut pkt[2..4], 11, big_endian); // major 11
    write_u16(&mut pkt[4..6], 0, big_endian); // minor 0
    write_u16(&mut pkt[6..8], words, big_endian);
    pkt.extend_from_slice(&body);
    pkt
}

fn make_reply_header(seq: u16, data_byte: u8, extra_words: u32, be: bool) -> [u8; 32] {
    let mut rep = [0u8; 32];
    rep[0] = 1; // Reply
    rep[1] = data_byte;
    write_u16(&mut rep[2..4], seq, be);
    write_u32(&mut rep[4..8], extra_words, be);
    rep
}

fn parse_window_value_list(
    mask: u32,
    values: &[u8],
    be: bool,
    bg_pixel: &mut u32,
    override_redirect: &mut bool,
    event_mask: &mut u32,
) {
    let mut off = 0usize;
    for bit in 0..15 {
        if (mask & (1 << bit)) != 0 {
            if off + 4 > values.len() {
                break;
            }
            let val = read_u32(&values[off..off + 4], be);
            match bit {
                1 => *bg_pixel = val,
                9 => *override_redirect = val != 0,
                11 => *event_mask = val,
                _ => {}
            }
            off += 4;
        }
    }
}

fn parse_gc_value_list(mask: u32, values: &[u8], be: bool, gc: &mut X11GraphicsContext) {
    let mut off = 0usize;
    for bit in 0..23 {
        if (mask & (1 << bit)) != 0 {
            if off + 4 > values.len() {
                break;
            }
            let val = read_u32(&values[off..off + 4], be);
            match bit {
                2 => gc.fg_pixel = val,
                3 => gc.bg_pixel = val,
                _ => {}
            }
            off += 4;
        }
    }
}

fn handle_x11_client(
    mut stream: TcpStream,
    client_id: usize,
    world: Arc<Mutex<X11World>>,
    alive: Arc<AtomicBool>,
) {
    let _ = stream.set_nodelay(true);
    let mut init_hdr = [0u8; 12];
    if stream.read_exact(&mut init_hdr).is_err() {
        return;
    }
    let big_endian = init_hdr[0] == b'B';
    if !big_endian && init_hdr[0] != b'l' {
        return;
    }
    let auth_name_len = read_u16(&init_hdr[6..8], big_endian) as usize;
    let auth_data_len = read_u16(&init_hdr[8..10], big_endian) as usize;
    let pad4 = |n: usize| (n + 3) & !3;
    let auth_bytes_total = pad4(auth_name_len) + pad4(auth_data_len);
    if auth_bytes_total > 0 {
        let mut auth_buf = vec![0u8; auth_bytes_total];
        if stream.read_exact(&mut auth_buf).is_err() {
            return;
        }
    }

    let resource_base = ((client_id as u32).max(1) & 0x7FF) << 21;
    let (sw, sh) = {
        let mut w = world.lock().unwrap_or_else(|e| e.into_inner());
        if let Ok(cloned) = stream.try_clone() {
            w.clients.insert(
                client_id,
                X11ClientConn {
                    big_endian,
                    stream: cloned,
                },
            );
        }
        w.dirty = true;
        (w.screen_w, w.screen_h)
    };

    let setup_pkt = build_x11_setup_success_packet(big_endian, resource_base, sw, sh);
    if stream.write_all(&setup_pkt).is_err() {
        world.lock().unwrap_or_else(|e| e.into_inner()).remove_client(client_id);
        return;
    }
    let _ = stream.flush();

    let mut seq: u16 = 0;
    let mut hdr4 = [0u8; 4];

    while alive.load(Ordering::SeqCst) {
        if stream.read_exact(&mut hdr4).is_err() {
            break;
        }
        seq = seq.wrapping_add(1);
        let opcode = hdr4[0];
        let detail = hdr4[1];
        let len_words = read_u16(&hdr4[2..4], big_endian) as usize;

        let payload = if len_words == 0 {
            // BIG-REQUESTS 32-bit extended length
            let mut ext4 = [0u8; 4];
            if stream.read_exact(&mut ext4).is_err() {
                break;
            }
            let total_words = read_u32(&ext4, big_endian) as usize;
            let body_bytes = total_words.saturating_sub(2).min(4 * 1024 * 1024) * 4;
            let mut b = vec![0u8; body_bytes];
            if body_bytes > 0 && stream.read_exact(&mut b).is_err() {
                break;
            }
            b
        } else {
            let body_bytes = len_words.saturating_sub(1) * 4;
            let mut b = vec![0u8; body_bytes];
            if body_bytes > 0 && stream.read_exact(&mut b).is_err() {
                break;
            }
            b
        };

        let mut reply_bytes: Option<Vec<u8>> = None;
        {
            let mut w = world.lock().unwrap_or_else(|e| e.into_inner());
            match opcode {
                1 => {
                    // CreateWindow
                    if payload.len() >= 28 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let parent = read_u32(&payload[4..8], big_endian);
                        let x = read_i16(&payload[8..10], big_endian);
                        let y = read_i16(&payload[10..12], big_endian);
                        let width = read_u16(&payload[12..14], big_endian);
                        let height = read_u16(&payload[14..16], big_endian);
                        let mask = read_u32(&payload[24..28], big_endian);
                        let mut bg_pixel = 0x001E_293B;
                        let mut override_redir = false;
                        let mut ev_mask = 0u32;
                        parse_window_value_list(
                            mask,
                            &payload[28..],
                            big_endian,
                            &mut bg_pixel,
                            &mut override_redir,
                            &mut ev_mask,
                        );
                        // Auto-cascade top-level windows placed at (0,0)
                        let (fx, fy) = if parent == ROOT_WINDOW_ID && x == 0 && y == 0 && !override_redir {
                            let offset = ((w.window_z_order.len() % 8) as i16) * 28 + 36;
                            (offset, offset)
                        } else {
                            (x, y)
                        };
                        let mut win = X11Drawable::new_window(
                            wid,
                            parent,
                            fx,
                            fy,
                            width,
                            height,
                            if detail == 0 { 24 } else { detail },
                            client_id,
                            bg_pixel,
                        );
                        win.override_redirect = override_redir;
                        win.event_mask = ev_mask;
                        w.drawables.insert(wid, win);
                        if !w.window_z_order.contains(&wid) {
                            w.window_z_order.push(wid);
                        }
                        if parent == ROOT_WINDOW_ID {
                            w.focused_window = wid;
                        }
                    }
                }
                2 => {
                    // ChangeWindowAttributes
                    if payload.len() >= 8 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let mask = read_u32(&payload[4..8], big_endian);
                        if let Some(win) = w.drawables.get_mut(&wid) {
                            let mut bg = win.bg_pixel;
                            let mut or = win.override_redirect;
                            let mut em = win.event_mask;
                            parse_window_value_list(mask, &payload[8..], big_endian, &mut bg, &mut or, &mut em);
                            win.bg_pixel = bg;
                            win.override_redirect = or;
                            win.event_mask = em;
                        }
                    }
                }
                3 => {
                    // GetWindowAttributes
                    let wid = read_u32(&payload, big_endian);
                    let mapped = w.drawables.get(&wid).map(|d| d.mapped).unwrap_or(false);
                    let mut rep = make_reply_header(seq, 0, 3, big_endian).to_vec();
                    write_u32(&mut rep[8..12], ROOT_VISUAL_24, big_endian);
                    write_u16(&mut rep[12..14], 1, big_endian); // InputOutput
                    rep[14] = 1; // bit-gravity
                    rep[15] = 1; // win-gravity
                    write_u32(&mut rep[16..20], 0xFFFF_FFFF, big_endian);
                    rep[26] = if mapped { 2 } else { 0 }; // IsViewable = 2
                    rep.extend_from_slice(&[0u8; 12]);
                    reply_bytes = Some(rep);
                }
                4 => {
                    // DestroyWindow
                    let wid = read_u32(&payload, big_endian);
                    if wid != ROOT_WINDOW_ID {
                        w.drawables.remove(&wid);
                        w.window_z_order.retain(|&x| x != wid);
                        w.dirty = true;
                    }
                }
                8 | 9 => {
                    // MapWindow / MapSubwindows
                    let wid = read_u32(&payload, big_endian);
                    if opcode == 8 {
                        let dims = if let Some(win) = w.drawables.get_mut(&wid) {
                            win.mapped = true;
                            Some((win.width, win.height))
                        } else {
                            None
                        };
                        if let Some((ww, wh)) = dims {
                            w.focused_window = wid;
                            w.send_map_notify(wid);
                            w.send_expose(wid, ww, wh);
                            w.dirty = true;
                        }
                    } else {
                        let children: Vec<(u32, u16, u16)> = w
                            .drawables
                            .values_mut()
                            .filter(|d| d.parent == wid && !d.is_pixmap)
                            .map(|d| {
                                d.mapped = true;
                                (d.id, d.width, d.height)
                            })
                            .collect();
                        for (cid, cw, ch) in children {
                            w.send_expose(cid, cw, ch);
                        }
                        w.dirty = true;
                    }
                }
                10 => {
                    // UnmapWindow
                    let wid = read_u32(&payload, big_endian);
                    if let Some(win) = w.drawables.get_mut(&wid) {
                        win.mapped = false;
                        w.dirty = true;
                    }
                }
                12 => {
                    // ConfigureWindow
                    if payload.len() >= 8 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let mask = read_u16(&payload[4..6], big_endian);
                        let mut off = 8usize;
                        let mut nx = None;
                        let mut ny = None;
                        let mut nw = None;
                        let mut nh = None;
                        for bit in 0..7 {
                            if (mask & (1 << bit)) != 0 && off + 4 <= payload.len() {
                                match bit {
                                    0 => nx = Some(read_i16(&payload[off..off + 2], big_endian)),
                                    1 => ny = Some(read_i16(&payload[off..off + 2], big_endian)),
                                    2 => nw = Some(read_u16(&payload[off..off + 2], big_endian)),
                                    3 => nh = Some(read_u16(&payload[off..off + 2], big_endian)),
                                    _ => {}
                                }
                                off += 4;
                            }
                        }
                        let mut resized = None;
                        if let Some(win) = w.drawables.get_mut(&wid) {
                            if let Some(vx) = nx {
                                win.x = vx;
                            }
                            if let Some(vy) = ny {
                                win.y = vy;
                            }
                            let tw = nw.unwrap_or(win.width);
                            let th = nh.unwrap_or(win.height);
                            if tw != win.width || th != win.height {
                                win.resize(tw, th);
                                resized = Some((tw, th));
                            }
                        }
                        w.send_configure_notify(wid);
                        if let Some((tw, th)) = resized {
                            w.send_expose(wid, tw, th);
                        }
                        w.dirty = true;
                    }
                }
                14 => {
                    // GetGeometry
                    let did = read_u32(&payload, big_endian);
                    let (depth, x, y, ww, wh) = w
                        .drawables
                        .get(&did)
                        .map(|d| (d.depth, d.x, d.y, d.width, d.height))
                        .unwrap_or((24, 0, 0, w.screen_w, w.screen_h));
                    let mut rep = make_reply_header(seq, depth, 0, big_endian);
                    write_u32(&mut rep[8..12], ROOT_WINDOW_ID, big_endian);
                    write_i16(&mut rep[12..14], x, big_endian);
                    write_i16(&mut rep[14..16], y, big_endian);
                    write_u16(&mut rep[16..18], ww, big_endian);
                    write_u16(&mut rep[18..20], wh, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                15 => {
                    // QueryTree
                    let wid = read_u32(&payload, big_endian);
                    let parent = w.drawables.get(&wid).map(|d| d.parent).unwrap_or(0);
                    let children: Vec<u32> = w
                        .window_z_order
                        .iter()
                        .copied()
                        .filter(|id| w.drawables.get(id).map(|d| d.parent == wid).unwrap_or(false))
                        .collect();
                    let mut rep = make_reply_header(seq, 0, children.len() as u32, big_endian).to_vec();
                    write_u32(&mut rep[8..12], ROOT_WINDOW_ID, big_endian);
                    write_u32(&mut rep[12..16], parent, big_endian);
                    write_u16(&mut rep[16..18], children.len() as u16, big_endian);
                    for cid in children {
                        let mut b4 = [0u8; 4];
                        write_u32(&mut b4, cid, big_endian);
                        rep.extend_from_slice(&b4);
                    }
                    reply_bytes = Some(rep);
                }
                16 => {
                    // InternAtom
                    if payload.len() >= 4 {
                        let name_len = read_u16(&payload[0..2], big_endian) as usize;
                        let end = (4 + name_len).min(payload.len());
                        let name = String::from_utf8_lossy(&payload[4..end]).to_string();
                        let atom = w.intern_atom(&name, detail != 0);
                        let mut rep = make_reply_header(seq, 0, 0, big_endian);
                        write_u32(&mut rep[8..12], atom, big_endian);
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                17 => {
                    // GetAtomName
                    let atom = read_u32(&payload, big_endian);
                    let name = w.atoms_by_id.get(&atom).cloned().unwrap_or_default();
                    let bytes = name.as_bytes();
                    let padded = (bytes.len() + 3) & !3;
                    let mut rep =
                        make_reply_header(seq, 0, (padded / 4) as u32, big_endian).to_vec();
                    write_u16(&mut rep[8..10], bytes.len() as u16, big_endian);
                    rep.extend_from_slice(bytes);
                    while rep.len() < 32 + padded {
                        rep.push(0);
                    }
                    reply_bytes = Some(rep);
                }
                18 => {
                    // ChangeProperty
                    if payload.len() >= 20 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let prop_atom = read_u32(&payload[4..8], big_endian);
                        let type_atom = read_u32(&payload[8..12], big_endian);
                        let fmt = payload[12];
                        let data_units = read_u32(&payload[16..20], big_endian) as usize;
                        let byte_len = match fmt {
                            16 => data_units * 2,
                            32 => data_units * 4,
                            _ => data_units,
                        };
                        let end = (20 + byte_len).min(payload.len());
                        let data = payload[20..end].to_vec();
                        let net_wm_name = w.intern_atom("_NET_WM_NAME", false);
                        if let Some(win) = w.drawables.get_mut(&wid) {
                            if prop_atom == 39 || prop_atom == net_wm_name {
                                let t = String::from_utf8_lossy(&data).trim().to_string();
                                if !t.is_empty() {
                                    win.title = t;
                                }
                            }
                            win.properties.insert(prop_atom, (type_atom, fmt, data));
                        }
                        w.dirty = true;
                    }
                }
                20 => {
                    // GetProperty
                    if payload.len() >= 20 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let prop_atom = read_u32(&payload[4..8], big_endian);
                        if let Some((type_atom, fmt, data)) = w
                            .drawables
                            .get(&wid)
                            .and_then(|d| d.properties.get(&prop_atom))
                            .cloned()
                        {
                            let padded = (data.len() + 3) & !3;
                            let units = match fmt {
                                16 => data.len() / 2,
                                32 => data.len() / 4,
                                _ => data.len(),
                            };
                            let mut rep =
                                make_reply_header(seq, fmt, (padded / 4) as u32, big_endian).to_vec();
                            write_u32(&mut rep[8..12], type_atom, big_endian);
                            write_u32(&mut rep[16..20], units as u32, big_endian);
                            rep.extend_from_slice(&data);
                            while rep.len() < 32 + padded {
                                rep.push(0);
                            }
                            reply_bytes = Some(rep);
                        } else {
                            let rep = make_reply_header(seq, 0, 0, big_endian);
                            reply_bytes = Some(rep.to_vec());
                        }
                    }
                }
                23 => {
                    // GetSelectionOwner
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                26 => {
                    // GrabPointer -> Success (0)
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                38 => {
                    // QueryPointer
                    let wid = read_u32(&payload, big_endian);
                    let (ax, ay) = w.window_abs_origin(wid);
                    let wx = (w.pointer_x as i32 - ax) as i16;
                    let wy = (w.pointer_y as i32 - ay) as i16;
                    let mut rep = make_reply_header(seq, 1, 0, big_endian);
                    write_u32(&mut rep[8..12], ROOT_WINDOW_ID, big_endian);
                    write_u32(&mut rep[12..16], 0, big_endian);
                    write_i16(&mut rep[16..18], w.pointer_x, big_endian);
                    write_i16(&mut rep[18..20], w.pointer_y, big_endian);
                    write_i16(&mut rep[20..22], wx, big_endian);
                    write_i16(&mut rep[22..24], wy, big_endian);
                    write_u16(&mut rep[24..26], w.button_mask, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                40 => {
                    // TranslateCoordinates
                    if payload.len() >= 12 {
                        let src_w = read_u32(&payload[0..4], big_endian);
                        let dst_w = read_u32(&payload[4..8], big_endian);
                        let sx = read_i16(&payload[8..10], big_endian) as i32;
                        let sy = read_i16(&payload[10..12], big_endian) as i32;
                        let (sax, say) = w.window_abs_origin(src_w);
                        let (dax, day) = w.window_abs_origin(dst_w);
                        let mut rep = make_reply_header(seq, 1, 0, big_endian);
                        write_i16(&mut rep[12..14], (sax + sx - dax) as i16, big_endian);
                        write_i16(&mut rep[14..16], (say + sy - day) as i16, big_endian);
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                43 => {
                    // GetInputFocus
                    let mut rep = make_reply_header(seq, 1, 0, big_endian);
                    write_u32(&mut rep[8..12], w.focused_window, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                47 | 48 => {
                    // QueryFont / QueryTextExtents -> fixed 7x13 metrics so XLoadQueryFont always succeeds
                    if opcode == 47 {
                        let mut rep = make_reply_header(seq, 0, 7, big_endian).to_vec();
                        // min-bounds (12 bytes) at rep[8..20], max-bounds (12 bytes) at rep[24..36]
                        let mut extra = vec![0u8; 28];
                        write_i16(&mut rep[10..12], 7, big_endian); // rightBearing
                        write_i16(&mut rep[12..14], 7, big_endian); // characterWidth
                        write_i16(&mut rep[14..16], 10, big_endian); // ascent
                        write_i16(&mut rep[16..18], 3, big_endian); // descent
                        write_i16(&mut rep[26..28], 7, big_endian);
                        write_i16(&mut rep[28..30], 7, big_endian);
                        write_i16(&mut rep[30..32], 10, big_endian);
                        write_i16(&mut extra[0..2], 3, big_endian);
                        write_u16(&mut extra[8..10], 32, big_endian); // min-char
                        write_u16(&mut extra[10..12], 126, big_endian); // max-char
                        write_i16(&mut extra[20..22], 10, big_endian); // font-ascent
                        write_i16(&mut extra[22..24], 3, big_endian); // font-descent
                        rep.extend_from_slice(&extra);
                        reply_bytes = Some(rep);
                    } else {
                        let char_count = (payload.len().saturating_sub(4) / 2) as i16;
                        let mut rep = make_reply_header(seq, 0, 0, big_endian);
                        write_i16(&mut rep[8..10], 10, big_endian);
                        write_i16(&mut rep[10..12], 3, big_endian);
                        write_i16(&mut rep[12..14], 10, big_endian);
                        write_i16(&mut rep[14..16], 3, big_endian);
                        write_u32(&mut rep[16..20], (char_count as u32) * 7, big_endian);
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                49 => {
                    // ListFonts -> return "fixed"
                    let mut rep = make_reply_header(seq, 0, 2, big_endian).to_vec();
                    write_u16(&mut rep[8..10], 1, big_endian);
                    rep.extend_from_slice(&[5, b'f', b'i', b'x', b'e', b'd', 0, 0]);
                    reply_bytes = Some(rep);
                }
                53 => {
                    // CreatePixmap
                    if payload.len() >= 12 {
                        let pid = read_u32(&payload[0..4], big_endian);
                        let pw = read_u16(&payload[8..10], big_endian);
                        let ph = read_u16(&payload[10..12], big_endian);
                        let pm = X11Drawable::new_pixmap(pid, pw, ph, detail.max(1), client_id);
                        w.drawables.insert(pid, pm);
                    }
                }
                54 => {
                    // FreePixmap
                    let pid = read_u32(&payload, big_endian);
                    w.drawables.remove(&pid);
                }
                55 => {
                    // CreateGC
                    if payload.len() >= 12 {
                        let cid = read_u32(&payload[0..4], big_endian);
                        let mask = read_u32(&payload[8..12], big_endian);
                        let mut gc = X11GraphicsContext {
                            fg_pixel: 0x00F8_FAFC,
                            bg_pixel: 0x000F_172A,
                        };
                        parse_gc_value_list(mask, &payload[12..], big_endian, &mut gc);
                        w.gcs.insert(cid, gc);
                    }
                }
                56 => {
                    // ChangeGC
                    if payload.len() >= 8 {
                        let cid = read_u32(&payload[0..4], big_endian);
                        let mask = read_u32(&payload[4..8], big_endian);
                        if let Some(gc) = w.gcs.get_mut(&cid) {
                            parse_gc_value_list(mask, &payload[8..], big_endian, gc);
                        }
                    }
                }
                57 => {
                    // CopyGC
                    if payload.len() >= 12 {
                        let src = read_u32(&payload[0..4], big_endian);
                        let dst = read_u32(&payload[4..8], big_endian);
                        if let Some(sgc) = w.gcs.get(&src).cloned() {
                            w.gcs.insert(dst, sgc);
                        }
                    }
                }
                60 => {
                    // FreeGC
                    let cid = read_u32(&payload, big_endian);
                    w.gcs.remove(&cid);
                }
                61 => {
                    // ClearArea
                    if payload.len() >= 12 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let rx = read_i16(&payload[4..6], big_endian) as i32;
                        let ry = read_i16(&payload[6..8], big_endian) as i32;
                        let rw = read_u16(&payload[8..10], big_endian) as i32;
                        let rh = read_u16(&payload[10..12], big_endian) as i32;
                        let exp = detail != 0;
                        let mut dims = None;
                        if let Some(win) = w.drawables.get_mut(&wid) {
                            let fw = if rw == 0 { win.width as i32 - rx } else { rw };
                            let fh = if rh == 0 { win.height as i32 - ry } else { rh };
                            win.clear_rect(rx, ry, fw, fh);
                            dims = Some((win.width, win.height));
                        }
                        if exp {
                            if let Some((ww, wh)) = dims {
                                w.send_expose(wid, ww, wh);
                            }
                        }
                        w.dirty = true;
                    }
                }
                62 | 63 => {
                    // CopyArea / CopyPlane
                    if payload.len() >= 24 {
                        let src_id = read_u32(&payload[0..4], big_endian);
                        let dst_id = read_u32(&payload[4..8], big_endian);
                        let sx = read_i16(&payload[12..14], big_endian) as i32;
                        let sy = read_i16(&payload[14..16], big_endian) as i32;
                        let dx = read_i16(&payload[16..18], big_endian) as i32;
                        let dy = read_i16(&payload[18..20], big_endian) as i32;
                        let cw = read_u16(&payload[20..22], big_endian) as i32;
                        let ch = read_u16(&payload[22..24], big_endian) as i32;
                        if let Some((src_px, sw, sh)) = w
                            .drawables
                            .get(&src_id)
                            .map(|d| (d.pixels.clone(), d.width as i32, d.height as i32))
                        {
                            if let Some(dst) = w.drawables.get_mut(&dst_id) {
                                let dw = dst.width as i32;
                                let dh = dst.height as i32;
                                for row in 0..ch {
                                    for col in 0..cw {
                                        let r_sx = sx + col;
                                        let r_sy = sy + row;
                                        let r_dx = dx + col;
                                        let r_dy = dy + row;
                                        if r_sx >= 0
                                            && r_sy >= 0
                                            && r_sx < sw
                                            && r_sy < sh
                                            && r_dx >= 0
                                            && r_dy >= 0
                                            && r_dx < dw
                                            && r_dy < dh
                                        {
                                            let s_off = ((r_sy * sw + r_sx) * 4) as usize;
                                            let d_off = ((r_dy * dw + r_dx) * 4) as usize;
                                            dst.pixels[d_off..d_off + 4]
                                                .copy_from_slice(&src_px[s_off..s_off + 4]);
                                        }
                                    }
                                }
                                w.dirty = true;
                            }
                        }
                    }
                }
                65 => {
                    // PolyLine
                    if payload.len() >= 12 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let fg = w.gcs.get(&gcid).map(|g| g.fg_pixel).unwrap_or(0xFFFFFF);
                        let (r, g, b) = pixel_to_rgb(fg);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            let mut prev: Option<(i32, i32)> = None;
                            for pt in payload[8..].chunks_exact(4) {
                                let px = read_i16(&pt[0..2], big_endian) as i32;
                                let py = read_i16(&pt[2..4], big_endian) as i32;
                                let cur = if detail == 1 {
                                    if let Some((ox, oy)) = prev {
                                        (ox + px, oy + py)
                                    } else {
                                        (px, py)
                                    }
                                } else {
                                    (px, py)
                                };
                                if let Some((x0, y0)) = prev {
                                    draw_line_rgba(&mut d.pixels, dw, dh, x0, y0, cur.0, cur.1, (r, g, b, 255));
                                }
                                prev = Some(cur);
                            }
                            w.dirty = true;
                        }
                    }
                }
                66 => {
                    // PolySegment
                    if payload.len() >= 16 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let fg = w.gcs.get(&gcid).map(|g| g.fg_pixel).unwrap_or(0xFFFFFF);
                        let (r, g, b) = pixel_to_rgb(fg);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            for seg in payload[8..].chunks_exact(8) {
                                let x1 = read_i16(&seg[0..2], big_endian) as i32;
                                let y1 = read_i16(&seg[2..4], big_endian) as i32;
                                let x2 = read_i16(&seg[4..6], big_endian) as i32;
                                let y2 = read_i16(&seg[6..8], big_endian) as i32;
                                draw_line_rgba(&mut d.pixels, dw, dh, x1, y1, x2, y2, (r, g, b, 255));
                            }
                            w.dirty = true;
                        }
                    }
                }
                67 | 70 => {
                    // PolyRectangle (67) / PolyFillRectangle (70)
                    if payload.len() >= 16 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let fg = w.gcs.get(&gcid).map(|g| g.fg_pixel).unwrap_or(0xFFFFFF);
                        let (r, g, b) = pixel_to_rgb(fg);
                        let col = (r, g, b, 255);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            for rc in payload[8..].chunks_exact(8) {
                                let rx = read_i16(&rc[0..2], big_endian) as i32;
                                let ry = read_i16(&rc[2..4], big_endian) as i32;
                                let rw = read_u16(&rc[4..6], big_endian) as i32;
                                let rh = read_u16(&rc[6..8], big_endian) as i32;
                                if opcode == 70 {
                                    fill_rgba_rect(&mut d.pixels, dw, dh, rx, ry, rw, rh, col);
                                } else {
                                    draw_line_rgba(&mut d.pixels, dw, dh, rx, ry, rx + rw, ry, col);
                                    draw_line_rgba(&mut d.pixels, dw, dh, rx + rw, ry, rx + rw, ry + rh, col);
                                    draw_line_rgba(&mut d.pixels, dw, dh, rx + rw, ry + rh, rx, ry + rh, col);
                                    draw_line_rgba(&mut d.pixels, dw, dh, rx, ry + rh, rx, ry, col);
                                }
                            }
                            w.dirty = true;
                        }
                    }
                }
                69 => {
                    // FillPoly
                    if payload.len() >= 12 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let coord_mode = payload[9];
                        let fg = w.gcs.get(&gcid).map(|g| g.fg_pixel).unwrap_or(0xFFFFFF);
                        let (r, g, b) = pixel_to_rgb(fg);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let mut pts = Vec::new();
                            let mut prev = (0i32, 0i32);
                            for pt in payload[12..].chunks_exact(4) {
                                let px = read_i16(&pt[0..2], big_endian) as i32;
                                let py = read_i16(&pt[2..4], big_endian) as i32;
                                let cur = if coord_mode == 1 && !pts.is_empty() {
                                    (prev.0 + px, prev.1 + py)
                                } else {
                                    (px, py)
                                };
                                pts.push(cur);
                                prev = cur;
                            }
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            fill_polygon_rgba(&mut d.pixels, dw, dh, &pts, (r, g, b, 255));
                            w.dirty = true;
                        }
                    }
                }
                68 | 71 => {
                    // PolyArc / PolyFillArc
                    if payload.len() >= 20 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let fg = w.gcs.get(&gcid).map(|g| g.fg_pixel).unwrap_or(0xFFFFFF);
                        let (r, g, b) = pixel_to_rgb(fg);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            for arc in payload[8..].chunks_exact(12) {
                                let rx = read_i16(&arc[0..2], big_endian) as i32;
                                let ry = read_i16(&arc[2..4], big_endian) as i32;
                                let rw = read_u16(&arc[4..6], big_endian) as i32;
                                let rh = read_u16(&arc[6..8], big_endian) as i32;
                                fill_ellipse_rgba(&mut d.pixels, dw, dh, rx, ry, rw, rh, (r, g, b, 255));
                            }
                            w.dirty = true;
                        }
                    }
                }
                72 => {
                    // PutImage (ZPixmap 24/32bpp & 1-bit Bitmap)
                    if payload.len() >= 20 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let iw = read_u16(&payload[8..10], big_endian) as i32;
                        let ih = read_u16(&payload[10..12], big_endian) as i32;
                        let dx = read_i16(&payload[12..14], big_endian) as i32;
                        let dy = read_i16(&payload[14..16], big_endian) as i32;
                        let depth = payload[17];
                        let img_data = &payload[20..];
                        let (fg_p, bg_p) = w
                            .gcs
                            .get(&gcid)
                            .map(|g| (g.fg_pixel, g.bg_pixel))
                            .unwrap_or((0xFFFFFF, 0x000000));
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            if depth >= 24 && detail == 2 {
                                // ZPixmap 32-bit BGRX / BGRA
                                let stride = (iw * 4) as usize;
                                for row in 0..ih {
                                    let row_off = (row as usize) * stride;
                                    if row_off + stride > img_data.len() {
                                        break;
                                    }
                                    for col in 0..iw {
                                        let px_off = row_off + (col as usize) * 4;
                                        let b_val = img_data[px_off];
                                        let g_val = img_data[px_off + 1];
                                        let r_val = img_data[px_off + 2];
                                        put_rgba_px(
                                            &mut d.pixels,
                                            dw,
                                            dh,
                                            dx + col,
                                            dy + row,
                                            (r_val, g_val, b_val, 255),
                                        );
                                    }
                                }
                            } else if depth == 1 || detail == 0 {
                                let stride = (((iw + 31) / 32) * 4) as usize;
                                let fg_rgb = pixel_to_rgb(fg_p);
                                let bg_rgb = pixel_to_rgb(bg_p);
                                for row in 0..ih {
                                    let row_off = (row as usize) * stride;
                                    if row_off >= img_data.len() {
                                        break;
                                    }
                                    for col in 0..iw {
                                        let byte_idx = row_off + (col as usize) / 8;
                                        if byte_idx >= img_data.len() {
                                            break;
                                        }
                                        let bit = (img_data[byte_idx] >> (col & 7)) & 1;
                                        let c = if bit == 1 { fg_rgb } else { bg_rgb };
                                        put_rgba_px(&mut d.pixels, dw, dh, dx + col, dy + row, (c.0, c.1, c.2, 255));
                                    }
                                }
                            }
                            w.dirty = true;
                        }
                    }
                }
                74 | 76 => {
                    // PolyText8 (74) / ImageText8 (76)
                    if payload.len() >= 12 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gcid = read_u32(&payload[4..8], big_endian);
                        let mut tx = read_i16(&payload[8..10], big_endian) as i32;
                        let ty = (read_i16(&payload[10..12], big_endian) as i32) - 6;
                        let (fg_p, bg_p) = w
                            .gcs
                            .get(&gcid)
                            .map(|g| (g.fg_pixel, g.bg_pixel))
                            .unwrap_or((0xFFFFFF, 0x000000));
                        let fg_rgb = pixel_to_rgb(fg_p);
                        let bg_rgb = pixel_to_rgb(bg_p);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            if opcode == 76 {
                                let slen = (detail as usize).min(payload.len().saturating_sub(12));
                                let s = String::from_utf8_lossy(&payload[12..12 + slen]);
                                fill_rgba_rect(
                                    &mut d.pixels,
                                    dw,
                                    dh,
                                    tx,
                                    ty - 1,
                                    (slen as i32) * 7,
                                    9,
                                    (bg_rgb.0, bg_rgb.1, bg_rgb.2, 255),
                                );
                                draw_ascii_text(&mut d.pixels, dw, dh, tx, ty, &s, fg_rgb);
                            } else {
                                let mut idx = 12usize;
                                while idx + 2 <= payload.len() {
                                    let item_len = payload[idx] as usize;
                                    if item_len == 0 {
                                        break;
                                    }
                                    if item_len == 255 {
                                        idx += 5;
                                        continue;
                                    }
                                    let delta = payload[idx + 1] as i8 as i32;
                                    tx += delta;
                                    let end = (idx + 2 + item_len).min(payload.len());
                                    let s = String::from_utf8_lossy(&payload[idx + 2..end]);
                                    draw_ascii_text(&mut d.pixels, dw, dh, tx, ty, &s, fg_rgb);
                                    tx += (s.len() as i32) * 7;
                                    idx = end;
                                }
                            }
                            w.dirty = true;
                        }
                    }
                }
                84 => {
                    // AllocColor
                    if payload.len() >= 8 {
                        let r16 = read_u16(&payload[4..6], big_endian);
                        let g16 = read_u16(&payload[6..8], big_endian);
                        let b16 = if payload.len() >= 10 {
                            read_u16(&payload[8..10], big_endian)
                        } else {
                            0
                        };
                        let pixel =
                            (((r16 >> 8) as u32) << 16) | (((g16 >> 8) as u32) << 8) | ((b16 >> 8) as u32);
                        let mut rep = make_reply_header(seq, 0, 0, big_endian);
                        write_u16(&mut rep[8..10], r16, big_endian);
                        write_u16(&mut rep[10..12], g16, big_endian);
                        write_u16(&mut rep[12..14], b16, big_endian);
                        write_u32(&mut rep[16..20], pixel, big_endian);
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                85 | 92 => {
                    // AllocNamedColor (85) / LookupColor (92)
                    if payload.len() >= 8 {
                        let nlen = read_u16(&payload[4..6], big_endian) as usize;
                        let end = (8 + nlen).min(payload.len());
                        let cname = String::from_utf8_lossy(&payload[8..end]);
                        let (r16, g16, b16, pixel) = lookup_x11_named_color(&cname);
                        let mut rep = make_reply_header(seq, 0, 0, big_endian);
                        if opcode == 85 {
                            write_u32(&mut rep[8..12], pixel, big_endian);
                            write_u16(&mut rep[12..14], r16, big_endian);
                            write_u16(&mut rep[14..16], g16, big_endian);
                            write_u16(&mut rep[16..18], b16, big_endian);
                            write_u16(&mut rep[18..20], r16, big_endian);
                            write_u16(&mut rep[20..22], g16, big_endian);
                            write_u16(&mut rep[22..24], b16, big_endian);
                        } else {
                            write_u16(&mut rep[8..10], r16, big_endian);
                            write_u16(&mut rep[10..12], g16, big_endian);
                            write_u16(&mut rep[12..14], b16, big_endian);
                            write_u16(&mut rep[14..16], r16, big_endian);
                            write_u16(&mut rep[16..18], g16, big_endian);
                            write_u16(&mut rep[18..20], b16, big_endian);
                        }
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                98 => {
                    // QueryExtension
                    if payload.len() >= 4 {
                        let nlen = read_u16(&payload[0..2], big_endian) as usize;
                        let end = (4 + nlen).min(payload.len());
                        let ext_name = String::from_utf8_lossy(&payload[4..end]);
                        let mut rep = make_reply_header(seq, 0, 0, big_endian);
                        if ext_name == "BIG-REQUESTS" {
                            rep[8] = 1; // present
                            rep[9] = BIGREQ_MAJOR_OPCODE;
                        }
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                101 => {
                    // GetKeyboardMapping
                    let first = if !payload.is_empty() { payload[0].max(8) } else { 8 };
                    let count = if payload.len() >= 2 { payload[1] as usize } else { 248 };
                    let mut rep = make_reply_header(seq, 2, (count * 2) as u32, big_endian).to_vec();
                    for kc in 0..count {
                        let code = (first as usize) + kc;
                        let (lo_sym, hi_sym): (u32, u32) = if (32..=126).contains(&code) {
                            let c = code as u8 as char;
                            (c as u32, c.to_ascii_uppercase() as u32)
                        } else {
                            match code {
                                9 => (0xFF1B, 0xFF1B),  // Escape
                                22 => (0xFF08, 0xFF08), // BackSpace
                                23 => (0xFF09, 0xFF09), // Tab
                                36 => (0xFF0D, 0xFF0D), // Return
                                _ => (0, 0),
                            }
                        };
                        let mut b8 = [0u8; 8];
                        write_u32(&mut b8[0..4], lo_sym, big_endian);
                        write_u32(&mut b8[4..8], hi_sym, big_endian);
                        rep.extend_from_slice(&b8);
                    }
                    reply_bytes = Some(rep);
                }
                119 => {
                    // GetModifierMapping
                    let mut rep = make_reply_header(seq, 1, 2, big_endian).to_vec();
                    rep.extend_from_slice(&[50, 66, 37, 64, 0, 0, 0, 0]);
                    reply_bytes = Some(rep);
                }
                BIGREQ_MAJOR_OPCODE => {
                    // BigReqEnable -> max 4,194,303 4-byte words (16 MB)
                    let mut rep = make_reply_header(seq, 0, 0, big_endian);
                    write_u32(&mut rep[8..12], 4_194_303, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                _ => {
                    // Safe No-Op for non-reply requests (SetDashes, FreeCursor, SetClipRectangles, etc.)
                }
            }
        }

        if let Some(pkt) = reply_bytes {
            if stream.write_all(&pkt).is_err() {
                break;
            }
            let _ = stream.flush();
        }
    }

    world.lock().unwrap_or_else(|e| e.into_inner()).remove_client(client_id);
}

// ============================================================================
// X11ServerManager & External X Server Detection
// ============================================================================

struct EmbeddedX11Runtime {
    display_num: u16,
    listen_port: u16,
    alive: Arc<AtomicBool>,
    world: Arc<Mutex<X11World>>,
}

struct ExternalX11Runtime {
    display_num: u16,
    client_name: String,
    child: Child,
}

#[derive(Clone, Default)]
pub struct X11ServerManager {
    embedded: Arc<Mutex<Option<EmbeddedX11Runtime>>>,
    external: Arc<Mutex<Option<ExternalX11Runtime>>>,
}

pub fn detect_external_x11_binaries() -> Vec<String> {
    let mut found = Vec::new();
    #[cfg(target_os = "windows")]
    let candidates = [
        r"C:\Program Files\VcXsrv\vcxsrv.exe",
        r"C:\Program Files (x86)\VcXsrv\vcxsrv.exe",
        r"C:\Program Files\Xming\Xming.exe",
        r"C:\Program Files (x86)\Xming\Xming.exe",
        r"C:\cygwin64\bin\XWin.exe",
        "vcxsrv.exe",
        "Xming.exe",
    ];
    #[cfg(target_os = "macos")]
    let candidates = ["/opt/X11/bin/Xquartz", "Xquartz", "Xephyr"];
    #[cfg(target_os = "linux")]
    let candidates = ["Xephyr", "Xwayland", "Xvfb"];

    for cand in candidates {
        if cand.contains('\\') || cand.contains('/') {
            if std::path::Path::new(cand).is_file() && !found.contains(&cand.to_string()) {
                found.push(cand.to_string());
            }
        } else {
            #[cfg(target_os = "windows")]
            let which_cmd = "where";
            #[cfg(not(target_os = "windows"))]
            let which_cmd = "which";
            if let Ok(out) = Command::new(which_cmd).arg(cand).output() {
                if out.status.success() {
                    if let Some(first) = String::from_utf8_lossy(&out.stdout).lines().next() {
                        let p = first.trim().to_string();
                        if !p.is_empty() && !found.contains(&p) {
                            found.push(p);
                        }
                    }
                }
            }
        }
    }
    found
}

impl X11ServerManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get_status(&self) -> X11ServerStatus {
        let ext_bins = detect_external_x11_binaries();

        if let Some(rt) = self.embedded.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if rt.alive.load(Ordering::SeqCst) {
                let w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
                let env_str = format!("127.0.0.1:{}.0", rt.display_num);
                return X11ServerStatus {
                    running: true,
                    mode: "embedded".to_string(),
                    display_num: rt.display_num,
                    display_env: env_str,
                    listen_port: rt.listen_port,
                    screen_width: w.screen_w,
                    screen_height: w.screen_h,
                    connected_clients: w.clients.len(),
                    windows: w.summaries(),
                    external_servers: ext_bins,
                    external_client_used: None,
                };
            }
        }

        let mut ext_guard = self.external.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ext) = ext_guard.as_mut() {
            if matches!(ext.child.try_wait(), Ok(None)) {
                let env_str = format!("127.0.0.1:{}.0", ext.display_num);
                return X11ServerStatus {
                    running: true,
                    mode: "external".to_string(),
                    display_num: ext.display_num,
                    display_env: env_str,
                    listen_port: 6000 + ext.display_num,
                    screen_width: 1920,
                    screen_height: 1080,
                    connected_clients: 0,
                    windows: Vec::new(),
                    external_servers: ext_bins,
                    external_client_used: Some(ext.client_name.clone()),
                };
            } else {
                *ext_guard = None;
                set_active_x11_display_env(None);
            }
        }

        X11ServerStatus {
            running: false,
            mode: "stopped".to_string(),
            display_num: 0,
            display_env: "127.0.0.1:0.0".to_string(),
            listen_port: 6000,
            screen_width: 1280,
            screen_height: 800,
            connected_clients: 0,
            windows: Vec::new(),
            external_servers: ext_bins,
            external_client_used: None,
        }
    }

    pub fn stop(&self) {
        if let Some(rt) = self.embedded.lock().unwrap_or_else(|e| e.into_inner()).take() {
            rt.alive.store(false, Ordering::SeqCst);
            let _ = TcpStream::connect(("127.0.0.1", rt.listen_port));
        }
        if let Some(mut ext) = self.external.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let _ = ext.child.kill();
            let _ = ext.child.wait();
        }
        set_active_x11_display_env(None);
    }

    pub fn start_embedded(
        &self,
        app: AppHandle,
        preferred_display: Option<u16>,
        width: Option<u16>,
        height: Option<u16>,
    ) -> Result<X11ServerStatus, String> {
        // Reuse if already running
        if let Some(rt) = self.embedded.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if rt.alive.load(Ordering::SeqCst) {
                return Ok(self.get_status());
            }
        }
        self.stop();

        let start_d = preferred_display.unwrap_or(0);
        let mut bound: Option<(u16, TcpListener)> = None;
        for d in start_d..(start_d + 10) {
            let port = 6000 + d;
            if let Ok(l) = TcpListener::bind(("127.0.0.1", port)) {
                bound = Some((d, l));
                break;
            }
        }
        let (display_num, listener) =
            bound.ok_or_else(|| "Unable to bind local X11 TCP port (6000-6009)".to_string())?;
        let listen_port = 6000 + display_num;
        let sw = width.unwrap_or(1280).clamp(640, 2560);
        let sh = height.unwrap_or(800).clamp(480, 1600);

        let alive = Arc::new(AtomicBool::new(true));
        let world = Arc::new(Mutex::new(X11World::new(sw, sh)));

        // Accept thread for incoming X11 clients
        let alive_accept = Arc::clone(&alive);
        let world_accept = Arc::clone(&world);
        std::thread::spawn(move || {
            let mut next_cid = 1usize;
            for incoming in listener.incoming() {
                if !alive_accept.load(Ordering::SeqCst) {
                    break;
                }
                if let Ok(stream) = incoming {
                    let cid = next_cid;
                    next_cid += 1;
                    let w_cl = Arc::clone(&world_accept);
                    let a_cl = Arc::clone(&alive_accept);
                    std::thread::spawn(move || {
                        handle_x11_client(stream, cid, w_cl, a_cl);
                    });
                }
            }
        });

        // Compositor emitter thread (~25 fps when dirty)
        let alive_comp = Arc::clone(&alive);
        let world_comp = Arc::clone(&world);
        let app_comp = app.clone();
        std::thread::spawn(move || {
            let mut last_emit = Instant::now() - Duration::from_secs(1);
            while alive_comp.load(Ordering::SeqCst) {
                std::thread::sleep(Duration::from_millis(38));
                let payload_opt = {
                    let mut w = world_comp.lock().unwrap_or_else(|e| e.into_inner());
                    if w.dirty || last_emit.elapsed() > Duration::from_secs(3) {
                        w.dirty = false;
                        last_emit = Instant::now();
                        let rgba = w.composite_screen();
                        Some(X11FramePayload {
                            width: w.screen_w,
                            height: w.screen_h,
                            rgba_base64: base64::engine::general_purpose::STANDARD.encode(&rgba),
                            windows: w.summaries(),
                            connected_clients: w.clients.len(),
                        })
                    } else {
                        None
                    }
                };
                if let Some(frame) = payload_opt {
                    let _ = app_comp.emit("x11-frame", frame);
                }
            }
        });

        let env_val = format!("127.0.0.1:{}.0", display_num);
        set_active_x11_display_env(Some(env_val));

        *self.embedded.lock().unwrap_or_else(|e| e.into_inner()) = Some(EmbeddedX11Runtime {
            display_num,
            listen_port,
            alive,
            world,
        });

        Ok(self.get_status())
    }

    pub fn start_external(&self, display_num: Option<u16>) -> Result<X11ServerStatus, String> {
        let bins = detect_external_x11_binaries();
        let bin = bins.first().cloned().ok_or_else(|| {
            "No external host X Server found (VcXsrv / Xming / XQuartz). Use the Built-in Embedded X11 Server instead!"
                .to_string()
        })?;

        self.stop();
        let d = display_num.unwrap_or(0);
        let disp_arg = format!(":{}", d);
        let lower = bin.to_lowercase();
        let mut cmd = Command::new(&bin);
        if lower.contains("vcxsrv") || lower.contains("xming") || lower.contains("xwin") {
            cmd.args([&disp_arg, "-multiwindow", "-clipboard", "-wgl", "-ac"]);
        } else if lower.contains("xephyr") {
            cmd.args([&disp_arg, "-screen", "1280x800", "-ac", "-listen", "tcp"]);
        } else {
            cmd.arg(&disp_arg);
        }

        let child = cmd
            .spawn()
            .map_err(|e| format!("Failed launching external X Server ({}): {}", bin, e))?;

        set_active_x11_display_env(Some(format!("127.0.0.1:{}.0", d)));
        *self.external.lock().unwrap_or_else(|e| e.into_inner()) = Some(ExternalX11Runtime {
            display_num: d,
            client_name: bin,
            child,
        });

        Ok(self.get_status())
    }

    pub fn inject_pointer(&self, x: i16, y: i16, button: u8, kind: &str) {
        let guard = self.embedded.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rt) = guard.as_ref() else {
            return;
        };
        let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
        w.pointer_x = x;
        w.pointer_y = y;

        // Handle active window titlebar drag
        if let Some((drag_wid, ox, oy)) = w.dragging_win {
            if kind == "up" {
                w.dragging_win = None;
            } else {
                if let Some(win) = w.drawables.get_mut(&drag_wid) {
                    win.x = (x - ox).max(0);
                    win.y = (y - oy).max(0);
                }
                w.send_configure_notify(drag_wid);
                w.dirty = true;
                return;
            }
        }

        let Some((target_wid, lx, ly, on_tb, on_close)) = w.hit_test_window(x as i32, y as i32) else {
            return;
        };

        if kind == "down" {
            w.focused_window = target_wid;
            // Raise top-level window to front
            let mut root_anc = target_wid;
            while let Some(d) = w.drawables.get(&root_anc) {
                if d.parent == ROOT_WINDOW_ID || d.parent == 0 {
                    break;
                }
                root_anc = d.parent;
            }
            if let Some(pos) = w.window_z_order.iter().position(|&id| id == root_anc) {
                w.window_z_order.remove(pos);
                w.window_z_order.push(root_anc);
            }
            w.dirty = true;

            if on_close {
                w.close_window_gracefully(root_anc);
                return;
            }
            if on_tb {
                if let Some(top) = w.drawables.get(&root_anc) {
                    w.dragging_win = Some((root_anc, x - top.x, y - top.y));
                }
                return;
            }
        }

        let bit = match button {
            1 => 1 << 8,
            2 => 1 << 9,
            3 => 1 << 10,
            _ => 0,
        };
        if kind == "down" {
            w.button_mask |= bit;
        } else if kind == "up" {
            w.button_mask &= !bit;
        }

        let client_id = match w.drawables.get(&target_wid) {
            Some(d) => d.owner_client,
            None => return,
        };
        let px = w.pointer_x;
        let py = w.pointer_y;
        let bmask = w.button_mask;
        if let Some(conn) = w.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = match kind {
                "down" => 4, // ButtonPress
                "up" => 5,   // ButtonRelease
                _ => 6,      // MotionNotify
            };
            ev[1] = if kind == "move" { 0 } else { button.max(1) };
            write_u16(&mut ev[2..4], 1, conn.big_endian);
            write_u32(&mut ev[4..8], 0, conn.big_endian); // time
            write_u32(&mut ev[8..12], ROOT_WINDOW_ID, conn.big_endian);
            write_u32(&mut ev[12..16], target_wid, conn.big_endian);
            write_u32(&mut ev[16..20], 0, conn.big_endian);
            write_i16(&mut ev[20..22], px, conn.big_endian);
            write_i16(&mut ev[22..24], py, conn.big_endian);
            write_i16(&mut ev[24..26], lx as i16, conn.big_endian);
            write_i16(&mut ev[26..28], ly as i16, conn.big_endian);
            write_u16(&mut ev[28..30], bmask, conn.big_endian);
            ev[30] = 1; // same-screen
            conn.send_packet(&ev);
        }
    }

    pub fn inject_key(&self, keysym: u32, pressed: bool) {
        let guard = self.embedded.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rt) = guard.as_ref() else {
            return;
        };
        let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
        let target_wid = w.focused_window;
        let Some(client_id) = w.drawables.get(&target_wid).map(|d| d.owner_client) else {
            return;
        };
        if client_id == 0 {
            return;
        }
        let keycode: u8 = if (32..=126).contains(&keysym) {
            keysym as u8
        } else {
            match keysym {
                0xFF1B => 9,
                0xFF08 => 22,
                0xFF09 => 23,
                0xFF0D => 36,
                _ => return,
            }
        };
        let px = w.pointer_x;
        let py = w.pointer_y;
        let mut state_mask = w.button_mask;
        if (b'A'..=b'Z').contains(&(keysym as u8)) {
            state_mask |= 1; // ShiftMask
        }
        if let Some(conn) = w.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = if pressed { 2 } else { 3 }; // KeyPress / KeyRelease
            ev[1] = keycode;
            write_u16(&mut ev[2..4], 1, conn.big_endian);
            write_u32(&mut ev[8..12], ROOT_WINDOW_ID, conn.big_endian);
            write_u32(&mut ev[12..16], target_wid, conn.big_endian);
            write_i16(&mut ev[20..22], px, conn.big_endian);
            write_i16(&mut ev[22..24], py, conn.big_endian);
            write_u16(&mut ev[28..30], state_mask, conn.big_endian);
            ev[30] = 1;
            conn.send_packet(&ev);
        }
    }

    pub fn request_refresh(&self) {
        if let Some(rt) = self.embedded.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
            w.dirty = true;
        }
    }
}

/// Ensures an X11 DISPLAY endpoint is listening and ready when an SSH session requests X11 forwarding.
pub fn ensure_x11_display_for_ssh(app: &AppHandle, mgr: &X11ServerManager) -> String {
    if let Some(existing) = get_active_x11_display_env() {
        return existing;
    }
    // Check if an external X server is already listening on 127.0.0.1:6000
    if TcpStream::connect_timeout(
        &"127.0.0.1:6000".parse().unwrap(),
        Duration::from_millis(120),
    )
    .is_ok()
    {
        let env = "127.0.0.1:0.0".to_string();
        set_active_x11_display_env(Some(env.clone()));
        return env;
    }
    match mgr.start_embedded(app.clone(), Some(0), Some(1280), Some(800)) {
        Ok(st) => st.display_env,
        Err(_) => "127.0.0.1:0.0".to_string(),
    }
}

// ============================================================================
// Tauri Commands for X11 Server Management & Canvas Interaction
// ============================================================================

#[tauri::command]
pub fn get_x11_server_status(state: State<'_, X11ServerManager>) -> X11ServerStatus {
    state.get_status()
}

#[tauri::command]
pub fn start_x11_server(
    app: AppHandle,
    state: State<'_, X11ServerManager>,
    mode: Option<String>,
    display_num: Option<u16>,
    width: Option<u16>,
    height: Option<u16>,
) -> Result<X11ServerStatus, String> {
    if mode.as_deref() == Some("external") {
        state.start_external(display_num)
    } else {
        state.start_embedded(app, display_num, width, height)
    }
}

#[tauri::command]
pub fn stop_x11_server(state: State<'_, X11ServerManager>) -> X11ServerStatus {
    state.stop();
    state.get_status()
}

#[tauri::command]
pub fn x11_pointer_event(
    state: State<'_, X11ServerManager>,
    x: i16,
    y: i16,
    button: u8,
    kind: String,
) {
    state.inject_pointer(x, y, button, &kind);
}

#[tauri::command]
pub fn x11_key_event(state: State<'_, X11ServerManager>, keysym: u32, pressed: bool) {
    state.inject_key(keysym, pressed);
}

#[tauri::command]
pub fn x11_close_window(state: State<'_, X11ServerManager>, window_id: u32) {
    if let Some(rt) = state.embedded.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
        w.close_window_gracefully(window_id);
    }
}

#[tauri::command]
pub fn x11_request_refresh(state: State<'_, X11ServerManager>) {
    state.request_refresh();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_x11_setup_packet_alignment_and_header() {
        let pkt = build_x11_setup_success_packet(false, 0x0020_0000, 1280, 800);
        assert_eq!(pkt[0], 1); // Success
        assert_eq!(pkt.len() % 4, 0);
        let body_words = u16::from_le_bytes([pkt[6], pkt[7]]) as usize;
        assert_eq!(8 + body_words * 4, pkt.len());
    }

    #[test]
    fn test_x11_named_color_lookup() {
        let (r16, _, _, px) = lookup_x11_named_color("#ff0000");
        assert_eq!(r16, 65535);
        assert_eq!(px, 0x00FF_0000);
        let (_, _, _, blue_px) = lookup_x11_named_color("steelblue");
        assert_eq!(blue_px, 0x0046_82B4);
    }
}
