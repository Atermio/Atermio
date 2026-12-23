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

struct RawWindowSnapshot {
    id: u32,
    title: String,
    x: i16,
    y: i16,
    width: u16,
    height: u16,
    override_redirect: bool,
    focused: bool,
    rgba: Vec<u8>,
}

#[derive(Debug, Clone, Serialize)]
pub struct X11WindowLayer {
    pub id: u32,
    pub title: String,
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
    pub override_redirect: bool,
    pub focused: bool,
    pub png_base64: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct X11FramePayload {
    pub width: u16,
    pub height: u16,
    pub layers: Vec<X11WindowLayer>,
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
    input_only: bool,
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
            input_only: false,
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
            input_only: false,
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
    last_seq: u16,
}

impl X11ClientConn {
    fn send_packet(&mut self, bytes: &[u8]) -> bool {
        if self.stream.write_all(bytes).is_err() {
            return false;
        }
        let _ = self.stream.flush();
        true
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
    selections: HashMap<u32, u32>, // selection_atom -> owner_window_id
    close_pending: std::collections::HashSet<u32>,
    clients: HashMap<usize, X11ClientConn>,
    focused_window: u32,
    hovered_window: u32,
    grabbed_window: Option<u32>,
    active_pointer_grab: Option<(u32, bool)>, // (grab_window, owner_events)
    pointer_x: i16,
    pointer_y: i16,
    button_mask: u16,
    dragging_win: Option<(u32, i16, i16)>, // (win_id, offset_x, offset_y)
    start_time: Instant,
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
        root.title = "Atermio X11 Root".to_string();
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
            selections: HashMap::new(),
            close_pending: std::collections::HashSet::new(),
            clients: HashMap::new(),
            focused_window: ROOT_WINDOW_ID,
            hovered_window: 0,
            grabbed_window: None,
            active_pointer_grab: None,
            pointer_x: (screen_w / 2) as i16,
            pointer_y: (screen_h / 2) as i16,
            button_mask: 0,
            dragging_win: None,
            start_time: Instant::now(),
            dirty: true,
        }
    }

    fn now_ms(&self) -> u32 {
        (self.start_time.elapsed().as_millis() as u32).max(1)
    }

    /// Returns `[top_level, ..., win_id]` from direct child of `ROOT_WINDOW_ID` down to `win_id`.
    fn window_ancestor_chain(&self, mut win_id: u32) -> Vec<u32> {
        let mut chain = Vec::new();
        let mut guard = 0;
        while win_id != 0 && win_id != ROOT_WINDOW_ID && guard < 16 {
            let Some(d) = self.drawables.get(&win_id) else {
                break;
            };
            chain.push(win_id);
            win_id = d.parent;
            guard += 1;
        }
        chain.reverse();
        chain
    }

    /// Returns the direct child of `container_wid` that is an ancestor-or-self of `deep_wid` (or `0`).
    /// Required by X11R6 `QueryPointer` and `TranslateCoordinates` so GTK3 can resolve `toplevel_under_pointer`
    /// and client-side subwindows accurately.
    fn direct_child_containing(&self, container_wid: u32, mut deep_wid: u32) -> u32 {
        if deep_wid == 0 || deep_wid == container_wid {
            return 0;
        }
        let mut guard = 0;
        while deep_wid != 0 && guard < 16 {
            let Some(d) = self.drawables.get(&deep_wid) else {
                return 0;
            };
            if d.parent == container_wid {
                return deep_wid;
            }
            if d.parent == ROOT_WINDOW_ID || d.parent == 0 {
                break;
            }
            deep_wid = d.parent;
            guard += 1;
        }
        0
    }

    #[allow(clippy::too_many_arguments)]
    fn send_single_crossing(
        &mut self,
        win_id: u32,
        child_wid: u32,
        code: u8,   // 7 = EnterNotify, 8 = LeaveNotify
        detail: u8, // 0=Ancestor, 1=Virtual, 2=Inferior, 3=Nonlinear, 4=NonlinearVirtual
        mode: u8,   // 0=Normal, 1=Grab, 2=Ungrab
        root_x: i16,
        root_y: i16,
    ) {
        if win_id == 0 || win_id == ROOT_WINDOW_ID {
            return;
        }
        let needed_bit: u32 = if code == 7 { 1 << 4 } else { 1 << 5 }; // EnterWindowMask / LeaveWindowMask
        let Some((client_id, ev_mask)) = self
            .drawables
            .get(&win_id)
            .map(|d| (d.owner_client, d.event_mask))
        else {
            return;
        };
        if client_id == 0 || (ev_mask != 0 && (ev_mask & needed_bit) == 0) {
            return;
        }
        let (ax, ay) = self.window_abs_origin(win_id);
        let lx = (root_x as i32 - ax) as i16;
        let ly = (root_y as i32 - ay) as i16;
        let ts = self.now_ms();
        let bmask = self.button_mask;
        let has_focus = self.focused_window == win_id
            || self.is_descendant_of(self.focused_window, win_id);
        let flags: u8 = 0x02 | if has_focus { 0x01 } else { 0x00 }; // bit1 = same-screen, bit0 = focus
        if let Some(conn) = self.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = code;
            ev[1] = detail;
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], ts, conn.big_endian);
            write_u32(&mut ev[8..12], ROOT_WINDOW_ID, conn.big_endian);
            write_u32(&mut ev[12..16], win_id, conn.big_endian);
            write_u32(&mut ev[16..20], child_wid, conn.big_endian);
            write_i16(&mut ev[20..22], root_x, conn.big_endian);
            write_i16(&mut ev[22..24], root_y, conn.big_endian);
            write_i16(&mut ev[24..26], lx, conn.big_endian);
            write_i16(&mut ev[26..28], ly, conn.big_endian);
            write_u16(&mut ev[28..30], bmask, conn.big_endian);
            ev[30] = mode;
            ev[31] = flags;
            conn.send_packet(&ev);
        }
    }

    /// Delivers full X11R6 hierarchical `LeaveNotify` / `EnterNotify` events across the entire
    /// ancestor chain between `self.hovered_window` and `new_hover`.
    /// Crucial for GTK3 / Firefox (`gdkwindow.c` `proxy_pointer_event`): GTK3 only sets
    /// `toplevel_under_pointer` when the top-level `GtkWindow` receives `EnterNotify` (`NotifyNonlinearVirtual`
    /// when entering its full-size `MozContainer` child), without which GTK3 silently drops ALL
    /// `GDK_MOTION_NOTIFY` (hover) and `GDK_SCROLL` (mouse wheel) events!
    fn transition_pointer_hover(&mut self, new_hover: u32, mode: u8, root_x: i16, root_y: i16) {
        let old_hover = self.hovered_window;
        if old_hover == new_hover {
            return;
        }
        let old_chain = self.window_ancestor_chain(old_hover);
        let new_chain = self.window_ancestor_chain(new_hover);
        self.hovered_window = new_hover;

        let mut lcp = 0usize;
        while lcp < old_chain.len() && lcp < new_chain.len() && old_chain[lcp] == new_chain[lcp] {
            lcp += 1;
        }

        if lcp == old_chain.len() && !old_chain.is_empty() && new_chain.len() > old_chain.len() {
            // Moving from ancestor `old_hover` down into descendant `new_hover`
            let first_step = new_chain[lcp];
            self.send_single_crossing(old_hover, first_step, 8, 2, mode, root_x, root_y); // LeaveNotify (NotifyInferior)
            for idx in lcp..(new_chain.len() - 1) {
                self.send_single_crossing(
                    new_chain[idx],
                    new_chain[idx + 1],
                    7,
                    1,
                    mode,
                    root_x,
                    root_y,
                ); // EnterNotify (NotifyVirtual)
            }
            self.send_single_crossing(new_hover, 0, 7, 0, mode, root_x, root_y); // EnterNotify (NotifyAncestor)
        } else if lcp == new_chain.len() && !new_chain.is_empty() && old_chain.len() > new_chain.len() {
            // Moving from descendant `old_hover` up into ancestor `new_hover`
            self.send_single_crossing(old_hover, 0, 8, 0, mode, root_x, root_y); // LeaveNotify (NotifyAncestor)
            for idx in (lcp..(old_chain.len() - 1)).rev() {
                self.send_single_crossing(
                    old_chain[idx],
                    old_chain[idx + 1],
                    8,
                    1,
                    mode,
                    root_x,
                    root_y,
                ); // LeaveNotify (NotifyVirtual)
            }
            let prev_step = old_chain[lcp];
            self.send_single_crossing(new_hover, prev_step, 7, 2, mode, root_x, root_y); // EnterNotify (NotifyInferior)
        } else {
            // Nonlinear crossing (including entering from Root [empty] into [Toplevel, Child])
            if let Some(&last_old) = old_chain.last() {
                self.send_single_crossing(last_old, 0, 8, 3, mode, root_x, root_y); // LeaveNotify (NotifyNonlinear)
                if old_chain.len() > lcp + 1 {
                    for idx in (lcp..(old_chain.len() - 1)).rev() {
                        self.send_single_crossing(
                            old_chain[idx],
                            old_chain[idx + 1],
                            8,
                            4,
                            mode,
                            root_x,
                            root_y,
                        ); // LeaveNotify (NotifyNonlinearVirtual)
                    }
                }
            }
            if !new_chain.is_empty() {
                if new_chain.len() > lcp + 1 {
                    for idx in lcp..(new_chain.len() - 1) {
                        self.send_single_crossing(
                            new_chain[idx],
                            new_chain[idx + 1],
                            7,
                            4,
                            mode,
                            root_x,
                            root_y,
                        ); // EnterNotify (NotifyNonlinearVirtual)
                    }
                }
                if let Some(&last_new) = new_chain.last() {
                    self.send_single_crossing(last_new, 0, 7, 3, mode, root_x, root_y); // EnterNotify (NotifyNonlinear)
                }
            }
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
                if d.mapped
                    && d.parent == ROOT_WINDOW_ID
                    && !d.is_pixmap
                    && !d.input_only
                    && !d.override_redirect
                    && (d.width > 1 || d.height > 1)
                {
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

    /// Takes a fast raw RGBA snapshot of mapped top-level windows under the world lock so
    /// expensive PNG compression & Base64 encoding happen completely outside the mutex.
    fn snapshot_window_layers(&self) -> Vec<RawWindowSnapshot> {
        let mut snaps = Vec::new();
        for &top_id in &self.window_z_order {
            let Some(top) = self.drawables.get(&top_id) else {
                continue;
            };
            if !top.mapped
                || top.parent != ROOT_WINDOW_ID
                || top.is_pixmap
                || top.input_only
                || (top.width <= 1 && top.height <= 1)
            {
                continue;
            }
            let ww = top.width as i32;
            let wh = top.height as i32;
            let mut win_rgba = top.pixels.clone();
            self.composite_children(&mut win_rgba, ww, wh, top_id, 0, 0);
            let is_focused = self.focused_window == top_id
                || self.is_descendant_of(self.focused_window, top_id);
            snaps.push(RawWindowSnapshot {
                id: top_id,
                title: top.title.clone(),
                x: top.x,
                y: top.y,
                width: top.width,
                height: top.height,
                override_redirect: top.override_redirect,
                focused: is_focused,
                rgba: win_rgba,
            });
        }
        snaps
    }

    fn is_descendant_of(&self, mut win_id: u32, ancestor_id: u32) -> bool {
        let mut guard = 0;
        while win_id != 0 && win_id != ROOT_WINDOW_ID && guard < 16 {
            if win_id == ancestor_id {
                return true;
            }
            match self.drawables.get(&win_id) {
                Some(d) => win_id = d.parent,
                None => break,
            }
            guard += 1;
        }
        false
    }

    fn destroy_window_recursive(&mut self, win_id: u32) {
        if win_id == ROOT_WINDOW_ID {
            return;
        }
        let children: Vec<u32> = self
            .drawables
            .values()
            .filter(|d| d.parent == win_id && !d.is_pixmap)
            .map(|d| d.id)
            .collect();
        for cid in children {
            self.destroy_window_recursive(cid);
        }
        if self.hovered_window == win_id {
            self.hovered_window = 0;
        }
        if self.grabbed_window == Some(win_id) {
            self.grabbed_window = None;
        }
        if let Some((gw, _)) = self.active_pointer_grab {
            if gw == win_id {
                self.active_pointer_grab = None;
            }
        }
        if let Some((dw, _, _)) = self.dragging_win {
            if dw == win_id {
                self.dragging_win = None;
            }
        }
        self.close_pending.remove(&win_id);
        self.selections.retain(|_, &mut owner| owner != win_id);
        self.drawables.remove(&win_id);
        self.window_z_order.retain(|&x| x != win_id);
    }

    fn composite_children(&self, canvas: &mut [u8], sw: i32, sh: i32, parent_id: u32, px: i32, py: i32) {
        for &cid in &self.window_z_order {
            if let Some(ch) = self.drawables.get(&cid) {
                if ch.parent == parent_id && ch.mapped && !ch.is_pixmap && !ch.input_only {
                    let cx = px + ch.x as i32;
                    let cy = py + ch.y as i32;
                    blit_rgba(canvas, sw, sh, cx, cy, &ch.pixels, ch.width as i32, ch.height as i32);
                    self.composite_children(canvas, sw, sh, cid, cx, cy);
                }
            }
        }
    }

    fn send_reparent_notify(&mut self, win_id: u32, new_parent: u32, x: i16, y: i16) {
        let Some((client_id, override_redir)) = self
            .drawables
            .get(&win_id)
            .map(|d| (d.owner_client, d.override_redirect))
        else {
            return;
        };
        if let Some(conn) = self.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = 21; // ReparentNotify
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            write_u32(&mut ev[8..12], win_id, conn.big_endian);
            write_u32(&mut ev[12..16], new_parent, conn.big_endian);
            write_i16(&mut ev[16..18], x, conn.big_endian);
            write_i16(&mut ev[18..20], y, conn.big_endian);
            ev[20] = if override_redir { 1 } else { 0 };
            conn.send_packet(&ev);
        }
    }

    fn send_focus_event(&mut self, win_id: u32, code: u8) {
        if win_id == 0 || win_id == ROOT_WINDOW_ID {
            return;
        }
        let Some(client_id) = self.drawables.get(&win_id).map(|d| d.owner_client) else {
            return;
        };
        if client_id == 0 {
            return;
        }
        if let Some(conn) = self.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = code; // 9 = FocusIn, 10 = FocusOut
            ev[1] = 0; // NotifyAncestor
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            ev[8] = 0; // NotifyNormal
            conn.send_packet(&ev);
        }
    }

    fn top_level_ancestor(&self, mut win_id: u32) -> u32 {
        let mut guard = 0;
        while win_id != 0 && win_id != ROOT_WINDOW_ID && guard < 16 {
            match self.drawables.get(&win_id) {
                Some(d) if d.parent == ROOT_WINDOW_ID || d.parent == 0 => return win_id,
                Some(d) => win_id = d.parent,
                None => break,
            }
            guard += 1;
        }
        win_id
    }

    /// Updates X11 input focus and delivers FocusOut/FocusIn + ICCCM WM_TAKE_FOCUS so GTK3/Firefox
    /// activates text fields (address bar, search inputs) and accepts keyboard input.
    fn set_focus(&mut self, new_wid: u32) {
        if new_wid == 0 || new_wid == ROOT_WINDOW_ID {
            return;
        }
        let prev = self.focused_window;
        if prev == new_wid {
            return;
        }
        let prev_top = self.top_level_ancestor(prev);
        let new_top = self.top_level_ancestor(new_wid);
        self.focused_window = new_wid;

        if prev != 0 && prev != ROOT_WINDOW_ID {
            self.send_focus_event(prev, 10); // FocusOut
            if prev_top != prev && prev_top != new_top {
                self.send_focus_event(prev_top, 10);
            }
        }

        // Send ICCCM WM_TAKE_FOCUS if advertised on the top-level window (required by GTK3/Firefox)
        let wm_protocols = self.intern_atom("WM_PROTOCOLS", false);
        let wm_take_focus = self.intern_atom("WM_TAKE_FOCUS", false);
        if let Some(top_d) = self.drawables.get(&new_top).cloned() {
            let supports_take_focus = top_d
                .properties
                .get(&wm_protocols)
                .map(|(_, _, raw)| {
                    raw.chunks_exact(4).any(|c| {
                        u32::from_le_bytes([c[0], c[1], c[2], c[3]]) == wm_take_focus
                            || u32::from_be_bytes([c[0], c[1], c[2], c[3]]) == wm_take_focus
                    })
                })
                .unwrap_or(false);
            if supports_take_focus {
                let ts = self.now_ms();
                if let Some(conn) = self.clients.get_mut(&top_d.owner_client) {
                    let mut ev = [0u8; 32];
                    ev[0] = 33 | 0x80; // ClientMessage (synthetic)
                    ev[1] = 32;
                    write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                    write_u32(&mut ev[4..8], new_top, conn.big_endian);
                    write_u32(&mut ev[8..12], wm_protocols, conn.big_endian);
                    write_u32(&mut ev[12..16], wm_take_focus, conn.big_endian);
                    write_u32(&mut ev[16..20], ts, conn.big_endian);
                    conn.send_packet(&ev);
                }
            }
        }

        self.send_focus_event(new_wid, 9); // FocusIn
        if new_top != new_wid {
            self.send_focus_event(new_top, 9);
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
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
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
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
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
        let (rx, ry) = if d.parent == ROOT_WINDOW_ID {
            let (ax, ay) = self.window_abs_origin(win_id);
            (ax as i16, ay as i16)
        } else {
            (d.x, d.y)
        };
        if let Some(conn) = self.clients.get_mut(&d.owner_client) {
            let mut ev = [0u8; 32];
            ev[0] = 22; // ConfigureNotify
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            write_u32(&mut ev[8..12], win_id, conn.big_endian);
            write_u32(&mut ev[12..16], 0, conn.big_endian);
            write_i16(&mut ev[16..18], rx, conn.big_endian);
            write_i16(&mut ev[18..20], ry, conn.big_endian);
            write_u16(&mut ev[20..22], d.width, conn.big_endian);
            write_u16(&mut ev[22..24], d.height, conn.big_endian);
            write_u16(&mut ev[24..26], 0, conn.big_endian);
            ev[26] = if d.override_redirect { 1 } else { 0 };
            conn.send_packet(&ev);
        }
    }

    fn send_property_notify(&mut self, win_id: u32, atom: u32, deleted: bool) {
        let Some((client_id, mask)) = self
            .drawables
            .get(&win_id)
            .map(|d| (d.owner_client, d.event_mask))
        else {
            return;
        };
        // PropertyChangeMask = 1 << 22 (0x0040_0000)
        if (mask & (1 << 22)) == 0 {
            return;
        }
        let ts = self.now_ms();
        if let Some(conn) = self.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = 28; // PropertyNotify
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], win_id, conn.big_endian);
            write_u32(&mut ev[8..12], atom, conn.big_endian);
            write_u32(&mut ev[12..16], ts, conn.big_endian);
            ev[16] = if deleted { 1 } else { 0 };
            conn.send_packet(&ev);
        }
    }

    /// X11R6 Event Propagation: walks up the window ancestor chain from `start_wid` until finding a
    /// window whose `event_mask` selects `needed_mask` (returning `(event_win, direct_child)`),
    /// falling back to the top-level window if none explicitly opted in.
    fn resolve_event_target(&self, start_wid: u32, needed_mask: u32) -> Option<(u32, u32)> {
        let mut cur = start_wid;
        let mut prev_child = 0u32;
        let mut guard = 0;
        while cur != 0 && cur != ROOT_WINDOW_ID && guard < 16 {
            let Some(d) = self.drawables.get(&cur) else {
                break;
            };
            if (d.event_mask & needed_mask) != 0 {
                return Some((cur, prev_child));
            }
            if d.parent == ROOT_WINDOW_ID || d.parent == 0 {
                return Some((cur, prev_child));
            }
            prev_child = cur;
            cur = d.parent;
            guard += 1;
        }
        None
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

            // First click sends WM_DELETE_WINDOW gracefully; second click force-closes unresponsive windows
            if supports_delete && !self.close_pending.contains(&win_id) {
                self.close_pending.insert(win_id);
                let ts = self.now_ms();
                if let Some(conn) = self.clients.get_mut(&d.owner_client) {
                    let mut ev = [0u8; 32];
                    ev[0] = 33 | 0x80; // ClientMessage (synthetic)
                    ev[1] = 32; // format = 32
                    write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                    write_u32(&mut ev[4..8], win_id, conn.big_endian);
                    write_u32(&mut ev[8..12], wm_protocols, conn.big_endian);
                    write_u32(&mut ev[12..16], wm_delete, conn.big_endian);
                    write_u32(&mut ev[16..20], ts, conn.big_endian);
                    conn.send_packet(&ev);
                    return;
                }
            }
            self.close_pending.remove(&win_id);
            let owner_cid = d.owner_client;
            self.destroy_window_recursive(win_id);
            // If this was the client's last visible top-level window, shut down its TCP stream so the app exits cleanly
            let has_other_tops = self.drawables.values().any(|w| {
                w.owner_client == owner_cid
                    && w.parent == ROOT_WINDOW_ID
                    && !w.is_pixmap
                    && w.mapped
                    && (w.width > 1 || w.height > 1)
            });
            if !has_other_tops {
                if let Some(conn) = self.clients.get(&owner_cid) {
                    let _ = conn.stream.shutdown(std::net::Shutdown::Both);
                }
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
            if !top.mapped
                || top.parent != ROOT_WINDOW_ID
                || top.is_pixmap
                || top.input_only
                || (top.width <= 1 && top.height <= 1)
            {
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
            if self.hovered_window == id {
                self.hovered_window = 0;
            }
            if self.grabbed_window == Some(id) {
                self.grabbed_window = None;
            }
            self.drawables.remove(&id);
            self.window_z_order.retain(|&w| w != id);
        }
        self.dirty = true;
    }
}

fn fast_pixel_hash(w: u16, h: u16, rgba: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325 ^ ((w as u64) << 16) ^ (h as u64);
    // Process 8 bytes at a time for sub-0.05ms hashing
    let mut chunks = rgba.chunks_exact(8);
    for c in &mut chunks {
        let v = u64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]]);
        hash ^= v;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    for &b in chunks.remainder() {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn png_crc32(data: &[u8]) -> u32 {
    static TABLE: OnceLock<[u32; 256]> = OnceLock::new();
    let table = TABLE.get_or_init(|| {
        let mut t = [0u32; 256];
        for i in 0..256 {
            let mut c = i as u32;
            for _ in 0..8 {
                c = if (c & 1) != 0 {
                    0xEDB8_8320 ^ (c >> 1)
                } else {
                    c >> 1
                };
            }
            t[i] = c;
        }
        t
    });
    let mut crc: u32 = 0xFFFF_FFFF;
    for &b in data {
        crc = table[((crc ^ (b as u32)) & 0xFF) as usize] ^ (crc >> 8);
    }
    !crc
}

fn push_png_chunk(out: &mut Vec<u8>, tag: &[u8; 4], body: &[u8]) {
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(tag);
    out.extend_from_slice(body);
    let crc = png_crc32(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Fast, zero-extra-dependency PNG encoder (RGBA8) backed by `flate2::Compression::fast()`.
pub fn encode_rgba_png_fast(width: u32, height: u32, rgba: &[u8]) -> Vec<u8> {
    let mut png = Vec::with_capacity((width * height) as usize / 2 + 128);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // color type: RGBA
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    push_png_chunk(&mut png, b"IHDR", &ihdr);

    // Pre-assemble contiguous PNG scanlines (1 filter byte + row_bytes per row) so ZlibEncoder
    // processes the entire frame in a single C-speed `write_all` call instead of 2*height calls!
    let row_bytes = (width as usize) * 4;
    let h = height as usize;
    let stride_out = row_bytes + 1;
    let mut raw = vec![0u8; h * stride_out];
    for y in 0..h {
        let s_off = y * row_bytes;
        if s_off + row_bytes <= rgba.len() {
            let d_off = y * stride_out + 1; // raw[y * stride_out] is already 0 (Filter None)
            raw[d_off..d_off + row_bytes].copy_from_slice(&rgba[s_off..s_off + row_bytes]);
        }
    }
    let mut encoder = flate2::write::ZlibEncoder::new(
        Vec::with_capacity(raw.len() / 3 + 128),
        flate2::Compression::fast(),
    );
    let _ = encoder.write_all(&raw);
    let compressed = encoder.finish().unwrap_or_default();
    push_png_chunk(&mut png, b"IDAT", &compressed);
    push_png_chunk(&mut png, b"IEND", &[]);
    png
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
    if dw <= 0 || dh <= 0 || sw <= 0 || sh <= 0 {
        return;
    }
    // Fast path for full-size child surfaces (e.g. Firefox MozContainer covering 100% of GtkWindow)
    if dx == 0 && dy == 0 && sw == dw && sh == dh {
        let total = (dw as usize) * (dh as usize) * 4;
        if total <= src.len() && total <= dst.len() {
            dst[..total].copy_from_slice(&src[..total]);
            return;
        }
    }
    let col_start = 0.max(-dx);
    let col_end = sw.min(dw - dx);
    let row_start = 0.max(-dy);
    let row_end = sh.min(dh - dy);
    if col_end <= col_start || row_end <= row_start {
        return;
    }
    let copy_bytes = ((col_end - col_start) as usize) * 4;
    let src_stride = (sw as usize) * 4;
    let dst_stride = (dw as usize) * 4;
    let src_col_off = (col_start as usize) * 4;
    let dst_col_off = ((dx + col_start) as usize) * 4;
    for row in row_start..row_end {
        let s_off = (row as usize) * src_stride + src_col_off;
        let d_off = ((dy + row) as usize) * dst_stride + dst_col_off;
        if s_off + copy_bytes <= src.len() && d_off + copy_bytes <= dst.len() {
            dst[d_off..d_off + copy_bytes].copy_from_slice(&src[s_off..s_off + copy_bytes]);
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
    let vendor = b"Atermio Pure-Rust X11R6"; // 26 bytes -> pad to 28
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
                    last_seq: 0,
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

        let mut write_failed = false;
        let mut reply_bytes: Option<Vec<u8>> = None;
        {
            let mut w = world.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(conn) = w.clients.get_mut(&client_id) {
                conn.last_seq = seq;
            }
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
                        let win_class = read_u16(&payload[18..20], big_endian);
                        let mask = read_u32(&payload[24..28], big_endian);
                        let mut bg_pixel = if parent != ROOT_WINDOW_ID {
                            w.drawables.get(&parent).map(|p| p.bg_pixel).unwrap_or(0x001E_293B)
                        } else {
                            0x001E_293B
                        };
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
                        let (fx, fy) = if parent == ROOT_WINDOW_ID && x == 0 && y == 0 && !override_redir && win_class != 2 {
                            let visible_tops = w
                                .window_z_order
                                .iter()
                                .filter(|id| {
                                    w.drawables
                                        .get(id)
                                        .map(|d| d.parent == ROOT_WINDOW_ID && !d.is_pixmap && !d.input_only && (d.width > 1 || d.height > 1))
                                        .unwrap_or(false)
                                })
                                .count();
                            let offset = ((visible_tops % 8) as i16) * 32 + 36;
                            (offset, offset)
                        } else {
                            (x, y)
                        };
                        let parent_io = w.drawables.get(&parent).map(|p| p.input_only).unwrap_or(false);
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
                        win.input_only = win_class == 2 || (win_class == 0 && parent_io);
                        win.override_redirect = override_redir;
                        win.event_mask = ev_mask;
                        w.drawables.insert(wid, win);
                        if !w.window_z_order.contains(&wid) {
                            w.window_z_order.push(wid);
                        }
                        if parent == ROOT_WINDOW_ID && win_class != 2 && !override_redir {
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
                    let (mapped, input_only, override_redirect, ev_mask) = w
                        .drawables
                        .get(&wid)
                        .map(|d| (d.mapped, d.input_only, d.override_redirect, d.event_mask))
                        .unwrap_or((false, false, false, 0));
                    let mut rep = make_reply_header(seq, 0, 3, big_endian).to_vec();
                    write_u32(&mut rep[8..12], ROOT_VISUAL_24, big_endian);
                    write_u16(&mut rep[12..14], if input_only { 2 } else { 1 }, big_endian);
                    rep[14] = 1; // bit-gravity
                    rep[15] = 1; // win-gravity
                    write_u32(&mut rep[16..20], 0xFFFF_FFFF, big_endian);
                    rep[26] = if mapped { 2 } else { 0 }; // IsViewable = 2
                    rep[27] = if override_redirect { 1 } else { 0 };
                    let mut extra = [0u8; 12];
                    write_u32(&mut extra[0..4], ev_mask, big_endian); // all-event-masks
                    write_u32(&mut extra[4..8], ev_mask, big_endian); // your-event-mask
                    rep.extend_from_slice(&extra);
                    reply_bytes = Some(rep);
                }
                4 => {
                    // DestroyWindow
                    let wid = read_u32(&payload, big_endian);
                    if wid != ROOT_WINDOW_ID {
                        w.destroy_window_recursive(wid);
                        w.dirty = true;
                    }
                }
                5 => {
                    // DestroySubwindows
                    let wid = read_u32(&payload, big_endian);
                    let children: Vec<u32> = w
                        .drawables
                        .values()
                        .filter(|d| d.parent == wid && !d.is_pixmap)
                        .map(|d| d.id)
                        .collect();
                    for cid in children {
                        w.destroy_window_recursive(cid);
                    }
                    w.dirty = true;
                }
                7 => {
                    // ReparentWindow (critical for Tk/Qt/GTK wrapper windows!)
                    if payload.len() >= 12 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let new_parent = read_u32(&payload[4..8], big_endian);
                        let nx = read_i16(&payload[8..10], big_endian);
                        let ny = read_i16(&payload[10..12], big_endian);
                        if wid != ROOT_WINDOW_ID {
                            if let Some(win) = w.drawables.get_mut(&wid) {
                                win.parent = new_parent;
                                win.x = nx;
                                win.y = ny;
                            }
                            w.send_reparent_notify(wid, new_parent, nx, ny);
                            w.dirty = true;
                        }
                    }
                }
                8 | 9 => {
                    // MapWindow / MapSubwindows
                    let wid = read_u32(&payload, big_endian);
                    if opcode == 8 {
                        let dims = if let Some(win) = w.drawables.get_mut(&wid) {
                            win.mapped = true;
                            Some((win.width, win.height, win.parent, win.input_only, win.override_redirect))
                        } else {
                            None
                        };
                        if let Some((ww, wh, parent_id, is_io, is_or)) = dims {
                            // Raise newly mapped top-level window (including popup menus!) to top of Z-order
                            if parent_id == ROOT_WINDOW_ID {
                                if let Some(pos) = w.window_z_order.iter().position(|&id| id == wid) {
                                    w.window_z_order.remove(pos);
                                    w.window_z_order.push(wid);
                                }
                            }
                            w.send_map_notify(wid);
                            w.send_expose(wid, ww, wh);
                            if parent_id == ROOT_WINDOW_ID && !is_io && (ww > 1 || wh > 1) {
                                w.send_configure_notify(wid);
                                // NEVER steal focus from main window when an override_redirect popup/menu maps!
                                // (Sending FocusOut to parent causes GTK3/Firefox to immediately dismiss context menus.)
                                if !is_or {
                                    w.set_focus(wid);
                                }
                            }
                            // If the newly mapped window (e.g. a popup menu or child surface) now sits under the cursor,
                            // immediately transition hierarchical EnterNotify so GTK3 updates `toplevel_under_pointer`!
                            let px = w.pointer_x;
                            let py = w.pointer_y;
                            if let Some((cur_hover, _, _, false, false)) = w.hit_test_window(px as i32, py as i32) {
                                w.transition_pointer_hover(cur_hover, 0, px, py);
                            }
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
                    }
                    if let Some((gw, _)) = w.active_pointer_grab {
                        if gw == wid {
                            w.active_pointer_grab = None;
                        }
                    }
                    w.dirty = true;
                }
                11 => {
                    // UnmapSubwindows
                    let wid = read_u32(&payload, big_endian);
                    for d in w.drawables.values_mut() {
                        if d.parent == wid && !d.is_pixmap {
                            d.mapped = false;
                        }
                    }
                    w.dirty = true;
                }
                12 => {
                    // ConfigureWindow (supports x, y, width, height, and stack-mode Above/Below)
                    if payload.len() >= 8 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let mask = read_u16(&payload[4..6], big_endian);
                        let mut off = 8usize;
                        let mut nx = None;
                        let mut ny = None;
                        let mut nw = None;
                        let mut nh = None;
                        let mut stack_mode: Option<u8> = None;
                        for bit in 0..7 {
                            if (mask & (1 << bit)) != 0 && off + 4 <= payload.len() {
                                match bit {
                                    0 => nx = Some(read_i16(&payload[off..off + 2], big_endian)),
                                    1 => ny = Some(read_i16(&payload[off..off + 2], big_endian)),
                                    2 => nw = Some(read_u16(&payload[off..off + 2], big_endian)),
                                    3 => nh = Some(read_u16(&payload[off..off + 2], big_endian)),
                                    6 => stack_mode = Some(payload[off]),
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
                        if let Some(sm) = stack_mode {
                            if let Some(pos) = w.window_z_order.iter().position(|&id| id == wid) {
                                w.window_z_order.remove(pos);
                                if sm == 1 {
                                    w.window_z_order.insert(0, wid); // Below
                                } else {
                                    w.window_z_order.push(wid); // Above / TopIf
                                }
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
                    // ChangeProperty (detail: 0=Replace, 1=Prepend, 2=Append)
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
                        let incoming = &payload[20..end];
                        let net_wm_name = w.intern_atom("_NET_WM_NAME", false);
                        if let Some(win) = w.drawables.get_mut(&wid) {
                            let merged = match detail {
                                1 => {
                                    // Prepend
                                    let mut v = incoming.to_vec();
                                    if let Some((_, _, old)) = win.properties.get(&prop_atom) {
                                        v.extend_from_slice(old);
                                    }
                                    v
                                }
                                2 => {
                                    // Append
                                    let mut v = win
                                        .properties
                                        .get(&prop_atom)
                                        .map(|(_, _, old)| old.clone())
                                        .unwrap_or_default();
                                    v.extend_from_slice(incoming);
                                    v
                                }
                                _ => incoming.to_vec(),
                            };
                            if prop_atom == 39 || prop_atom == net_wm_name {
                                let t = String::from_utf8_lossy(&merged)
                                    .trim_matches(|c: char| c == '\0' || c.is_whitespace())
                                    .to_string();
                                if !t.is_empty() {
                                    win.title = t;
                                }
                            }
                            win.properties.insert(prop_atom, (type_atom, fmt, merged));
                        }
                        w.send_property_notify(wid, prop_atom, false);
                        w.dirty = true;
                    }
                }
                19 => {
                    // DeleteProperty
                    if payload.len() >= 8 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let prop_atom = read_u32(&payload[4..8], big_endian);
                        let existed = w
                            .drawables
                            .get_mut(&wid)
                            .and_then(|win| win.properties.remove(&prop_atom))
                            .is_some();
                        if existed {
                            w.send_property_notify(wid, prop_atom, true);
                        }
                    }
                }
                20 => {
                    // GetProperty (spec-compliant long_offset, long_length, bytes_after, delete flag)
                    if payload.len() >= 20 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        let prop_atom = read_u32(&payload[4..8], big_endian);
                        let req_type = read_u32(&payload[8..12], big_endian);
                        let long_offset = read_u32(&payload[12..16], big_endian) as usize;
                        let long_length = read_u32(&payload[16..20], big_endian) as usize;
                        let delete_after = detail != 0;

                        let prop_opt = w
                            .drawables
                            .get(&wid)
                            .and_then(|d| d.properties.get(&prop_atom))
                            .cloned();

                        if let Some((type_atom, fmt, data)) = prop_opt {
                            if req_type != 0 && req_type != type_atom {
                                // Type mismatch: return type + format + bytes_after = data.len(), 0 value bytes
                                let mut rep = make_reply_header(seq, fmt, 0, big_endian);
                                write_u32(&mut rep[8..12], type_atom, big_endian);
                                write_u32(&mut rep[12..16], data.len() as u32, big_endian);
                                reply_bytes = Some(rep.to_vec());
                            } else {
                                let start = (long_offset.saturating_mul(4)).min(data.len());
                                let max_bytes = long_length.saturating_mul(4);
                                let end = start.saturating_add(max_bytes).min(data.len());
                                let slice = &data[start..end];
                                let bytes_after = (data.len() - end) as u32;
                                let padded = (slice.len() + 3) & !3;
                                let units = match fmt {
                                    16 => slice.len() / 2,
                                    32 => slice.len() / 4,
                                    _ => slice.len(),
                                };
                                let mut rep =
                                    make_reply_header(seq, fmt, (padded / 4) as u32, big_endian).to_vec();
                                write_u32(&mut rep[8..12], type_atom, big_endian);
                                write_u32(&mut rep[12..16], bytes_after, big_endian);
                                write_u32(&mut rep[16..20], units as u32, big_endian);
                                rep.extend_from_slice(slice);
                                while rep.len() < 32 + padded {
                                    rep.push(0);
                                }
                                if delete_after && bytes_after == 0 {
                                    if let Some(win) = w.drawables.get_mut(&wid) {
                                        win.properties.remove(&prop_atom);
                                    }
                                    w.send_property_notify(wid, prop_atom, true);
                                }
                                reply_bytes = Some(rep);
                            }
                        } else {
                            let rep = make_reply_header(seq, 0, 0, big_endian);
                            reply_bytes = Some(rep.to_vec());
                        }
                    }
                }
                21 => {
                    // ListProperties -> return actual property atom IDs on window
                    let wid = read_u32(&payload, big_endian);
                    let atoms: Vec<u32> = w
                        .drawables
                        .get(&wid)
                        .map(|d| d.properties.keys().copied().collect())
                        .unwrap_or_default();
                    let mut rep = make_reply_header(seq, 0, atoms.len() as u32, big_endian).to_vec();
                    write_u16(&mut rep[8..10], atoms.len() as u16, big_endian);
                    for a in atoms {
                        let mut b4 = [0u8; 4];
                        write_u32(&mut b4, a, big_endian);
                        rep.extend_from_slice(&b4);
                    }
                    reply_bytes = Some(rep);
                }
                22 => {
                    // SetSelectionOwner
                    if payload.len() >= 12 {
                        let owner = read_u32(&payload[0..4], big_endian);
                        let sel_atom = read_u32(&payload[4..8], big_endian);
                        let ts = read_u32(&payload[8..12], big_endian);
                        let prev_owner = if owner == 0 {
                            w.selections.remove(&sel_atom)
                        } else {
                            w.selections.insert(sel_atom, owner)
                        };
                        if let Some(old_w) = prev_owner {
                            if old_w != owner {
                                if let Some(old_cid) = w.drawables.get(&old_w).map(|d| d.owner_client) {
                                    if let Some(conn) = w.clients.get_mut(&old_cid) {
                                        let mut ev = [0u8; 32];
                                        ev[0] = 29; // SelectionClear
                                        write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                                        write_u32(&mut ev[4..8], ts, conn.big_endian);
                                        write_u32(&mut ev[8..12], old_w, conn.big_endian);
                                        write_u32(&mut ev[12..16], sel_atom, conn.big_endian);
                                        conn.send_packet(&ev);
                                    }
                                }
                            }
                        }
                    }
                }
                23 => {
                    // GetSelectionOwner
                    let sel_atom = read_u32(&payload, big_endian);
                    let owner = w.selections.get(&sel_atom).copied().unwrap_or(0);
                    let mut rep = make_reply_header(seq, 0, 0, big_endian);
                    write_u32(&mut rep[8..12], owner, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                24 => {
                    // ConvertSelection -> forward SelectionRequest (30) to owner or reply SelectionNotify (31, property=0)
                    if payload.len() >= 20 {
                        let requestor = read_u32(&payload[0..4], big_endian);
                        let sel_atom = read_u32(&payload[4..8], big_endian);
                        let target_atom = read_u32(&payload[8..12], big_endian);
                        let prop_atom = read_u32(&payload[12..16], big_endian);
                        let ts = read_u32(&payload[16..20], big_endian);
                        let owner = w.selections.get(&sel_atom).copied().unwrap_or(0);
                        let owner_cid = if owner != 0 {
                            w.drawables.get(&owner).map(|d| d.owner_client)
                        } else {
                            None
                        };
                        if let Some(ocid) = owner_cid {
                            if let Some(conn) = w.clients.get_mut(&ocid) {
                                let mut ev = [0u8; 32];
                                ev[0] = 30; // SelectionRequest
                                write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                                write_u32(&mut ev[4..8], ts, conn.big_endian);
                                write_u32(&mut ev[8..12], owner, conn.big_endian);
                                write_u32(&mut ev[12..16], requestor, conn.big_endian);
                                write_u32(&mut ev[16..20], sel_atom, conn.big_endian);
                                write_u32(&mut ev[20..24], target_atom, conn.big_endian);
                                write_u32(&mut ev[24..28], prop_atom, conn.big_endian);
                                conn.send_packet(&ev);
                            }
                        } else if let Some(rcid) = w.drawables.get(&requestor).map(|d| d.owner_client) {
                            if let Some(conn) = w.clients.get_mut(&rcid) {
                                let mut ev = [0u8; 32];
                                ev[0] = 31; // SelectionNotify (property = None -> prevents clipboard stall!)
                                write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                                write_u32(&mut ev[4..8], ts, conn.big_endian);
                                write_u32(&mut ev[8..12], requestor, conn.big_endian);
                                write_u32(&mut ev[12..16], sel_atom, conn.big_endian);
                                write_u32(&mut ev[16..20], target_atom, conn.big_endian);
                                write_u32(&mut ev[20..24], 0, conn.big_endian);
                                conn.send_packet(&ev);
                            }
                        }
                    }
                }
                25 => {
                    // SendEvent -> forward 32-byte synthetic event (required for GTK3/Firefox XEMBED & SelectionNotify)
                    if payload.len() >= 40 {
                        let dest_raw = read_u32(&payload[0..4], big_endian);
                        let dest_wid = match dest_raw {
                            0 => w.hovered_window, // PointerWindow
                            1 => w.focused_window, // InputFocus
                            other => other,
                        };
                        if let Some(dest_cid) = w.drawables.get(&dest_wid).map(|d| d.owner_client) {
                            if dest_cid != 0 {
                                if let Some(conn) = w.clients.get_mut(&dest_cid) {
                                    let mut ev = [0u8; 32];
                                    ev.copy_from_slice(&payload[8..40]);
                                    ev[0] |= 0x80; // mark synthetic
                                    write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                                    conn.send_packet(&ev);
                                }
                            }
                        }
                    }
                }
                26 => {
                    // GrabPointer -> record active pointer grab & notify grab window hierarchy (crucial for GTK3/Firefox right-click menus!)
                    if payload.len() >= 4 {
                        let grab_win = read_u32(&payload[0..4], big_endian);
                        if grab_win != 0 {
                            let px = w.pointer_x;
                            let py = w.pointer_y;
                            w.active_pointer_grab = Some((grab_win, detail != 0));
                            w.transition_pointer_hover(grab_win, 1, px, py); // NotifyGrab
                        }
                    }
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                27 => {
                    // UngrabPointer
                    let prev_grab = w.active_pointer_grab.take().map(|(gw, _)| gw);
                    w.grabbed_window = None;
                    if prev_grab.is_some() {
                        let px = w.pointer_x;
                        let py = w.pointer_y;
                        let cur_hover = w
                            .hit_test_window(px as i32, py as i32)
                            .and_then(|(wid, _, _, tb, cl)| if !tb && !cl { Some(wid) } else { None })
                            .unwrap_or(0);
                        w.transition_pointer_hover(cur_hover, 2, px, py); // NotifyUngrab
                    }
                }
                31 => {
                    // GrabKeyboard -> Success (0)
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                38 => {
                    // QueryPointer -> returns exact direct child along the pointer ancestor chain
                    let wid = read_u32(&payload, big_endian);
                    let (ax, ay) = w.window_abs_origin(wid);
                    let wx = (w.pointer_x as i32 - ax) as i16;
                    let wy = (w.pointer_y as i32 - ay) as i16;
                    let deep_under = w
                        .hit_test_window(w.pointer_x as i32, w.pointer_y as i32)
                        .and_then(|(hw, _, _, tb, cl)| if !tb && !cl { Some(hw) } else { None })
                        .unwrap_or(0);
                    let child_under = w.direct_child_containing(wid, deep_under);
                    let mut rep = make_reply_header(seq, 1, 0, big_endian);
                    write_u32(&mut rep[8..12], ROOT_WINDOW_ID, big_endian);
                    write_u32(&mut rep[12..16], child_under, big_endian);
                    write_i16(&mut rep[16..18], w.pointer_x, big_endian);
                    write_i16(&mut rep[18..20], w.pointer_y, big_endian);
                    write_i16(&mut rep[20..22], wx, big_endian);
                    write_i16(&mut rep[22..24], wy, big_endian);
                    write_u16(&mut rep[24..26], w.button_mask, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                39 => {
                    // GetMotionEvents -> empty motion history
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                40 => {
                    // TranslateCoordinates -> includes direct child of dst_w if dst point lands inside one
                    if payload.len() >= 12 {
                        let src_w = read_u32(&payload[0..4], big_endian);
                        let dst_w = read_u32(&payload[4..8], big_endian);
                        let sx = read_i16(&payload[8..10], big_endian) as i32;
                        let sy = read_i16(&payload[10..12], big_endian) as i32;
                        let (sax, say) = w.window_abs_origin(src_w);
                        let (dax, day) = w.window_abs_origin(dst_w);
                        let abs_x = sax + sx;
                        let abs_y = say + sy;
                        let deep_hit = w
                            .hit_test_window(abs_x, abs_y)
                            .and_then(|(hw, _, _, tb, cl)| if !tb && !cl { Some(hw) } else { None })
                            .unwrap_or(0);
                        let child_id = w.direct_child_containing(dst_w, deep_hit);
                        let mut rep = make_reply_header(seq, 1, 0, big_endian);
                        write_u32(&mut rep[8..12], child_id, big_endian);
                        write_i16(&mut rep[12..14], (abs_x - dax) as i16, big_endian);
                        write_i16(&mut rep[14..16], (abs_y - day) as i16, big_endian);
                        reply_bytes = Some(rep.to_vec());
                    }
                }
                41 => {
                    // WarpPointer
                    if payload.len() >= 20 {
                        let dst_w = read_u32(&payload[4..8], big_endian);
                        let dx = read_i16(&payload[16..18], big_endian);
                        let dy = read_i16(&payload[18..20], big_endian);
                        if dst_w == 0 {
                            w.pointer_x = w.pointer_x.saturating_add(dx);
                            w.pointer_y = w.pointer_y.saturating_add(dy);
                        } else {
                            let (ax, ay) = w.window_abs_origin(dst_w);
                            w.pointer_x = (ax + dx as i32) as i16;
                            w.pointer_y = (ay + dy as i32) as i16;
                        }
                    }
                }
                42 => {
                    // SetInputFocus
                    if payload.len() >= 4 {
                        let wid = read_u32(&payload[0..4], big_endian);
                        if wid != 0 && wid != 1 {
                            w.set_focus(wid);
                            w.dirty = true;
                        }
                    }
                }
                43 => {
                    // GetInputFocus
                    let mut rep = make_reply_header(seq, 1, 0, big_endian);
                    write_u32(&mut rep[8..12], w.focused_window, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                44 => {
                    // QueryKeymap -> 32-byte zeroed bitmask (8 bytes header + 32 bytes = 40 bytes -> extra_words = 2)
                    let mut rep = make_reply_header(seq, 0, 2, big_endian).to_vec();
                    rep.extend_from_slice(&[0u8; 8]);
                    reply_bytes = Some(rep);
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
                        write_u16(&mut extra[12..14], 32, big_endian); // default-char (' ')
                        extra[19] = 1; // all-chars-exist = true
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
                50 => {
                    // ListFontsWithInfo -> terminating reply (name_len = 0, extra_words = 7)
                    let mut rep = make_reply_header(seq, 0, 7, big_endian).to_vec();
                    rep.extend_from_slice(&[0u8; 28]);
                    reply_bytes = Some(rep);
                }
                52 => {
                    // GetFontPath -> empty font path list
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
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
                    // CreateGC: X11R6 default foreground = 0 (black_pixel), background = 1 (white_pixel)
                    if payload.len() >= 12 {
                        let cid = read_u32(&payload[0..4], big_endian);
                        let mask = read_u32(&payload[8..12], big_endian);
                        let mut gc = X11GraphicsContext {
                            fg_pixel: 0x0000_0000,
                            bg_pixel: 0x00FF_FFFF,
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
                    // CopyArea / CopyPlane (row-wise slice blit with hoisted clipping; only clones touched region)
                    if payload.len() >= 24 {
                        let src_id = read_u32(&payload[0..4], big_endian);
                        let dst_id = read_u32(&payload[4..8], big_endian);
                        let sx = read_i16(&payload[12..14], big_endian) as i32;
                        let sy = read_i16(&payload[14..16], big_endian) as i32;
                        let dx = read_i16(&payload[16..18], big_endian) as i32;
                        let dy = read_i16(&payload[18..20], big_endian) as i32;
                        let cw = read_u16(&payload[20..22], big_endian) as i32;
                        let ch = read_u16(&payload[22..24], big_endian) as i32;
                        let dims_opt = match (w.drawables.get(&src_id), w.drawables.get(&dst_id)) {
                            (Some(s), Some(d)) => Some((s.width as i32, s.height as i32, d.width as i32, d.height as i32)),
                            _ => None,
                        };
                        if let Some((sw, sh, dw, dh)) = dims_opt {
                            let col_start = 0.max(-sx).max(-dx);
                            let col_end = cw.min(sw - sx).min(dw - dx);
                            let row_start = 0.max(-sy).max(-dy);
                            let row_end = ch.min(sh - sy).min(dh - dy);
                            if col_end > col_start && row_end > row_start {
                                let copy_cols = (col_end - col_start) as usize;
                                let copy_bytes = copy_cols * 4;
                                let copy_rows = (row_end - row_start) as usize;
                                // Extract ONLY the clipped source rectangle instead of cloning the full 4MB drawable
                                let mut rect_buf = vec![0u8; copy_rows * copy_bytes];
                                if let Some(src) = w.drawables.get(&src_id) {
                                    for r in 0..copy_rows {
                                        let r_sy = (sy + row_start + r as i32) as usize;
                                        let r_sx = (sx + col_start) as usize;
                                        let s_off = (r_sy * (sw as usize) + r_sx) * 4;
                                        let b_off = r * copy_bytes;
                                        if s_off + copy_bytes <= src.pixels.len() {
                                            rect_buf[b_off..b_off + copy_bytes]
                                                .copy_from_slice(&src.pixels[s_off..s_off + copy_bytes]);
                                        }
                                    }
                                }
                                if let Some(dst) = w.drawables.get_mut(&dst_id) {
                                    for r in 0..copy_rows {
                                        let r_dy = (dy + row_start + r as i32) as usize;
                                        let r_dx = (dx + col_start) as usize;
                                        let d_off = (r_dy * (dw as usize) + r_dx) * 4;
                                        let b_off = r * copy_bytes;
                                        if d_off + copy_bytes <= dst.pixels.len() {
                                            dst.pixels[d_off..d_off + copy_bytes]
                                                .copy_from_slice(&rect_buf[b_off..b_off + copy_bytes]);
                                        }
                                    }
                                    w.dirty = true;
                                }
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
                                // ZPixmap 32-bit BGRX / BGRA (hoisted clipping + tight row slice loop)
                                let stride = (iw as usize) * 4;
                                let col_start = 0.max(-dx);
                                let col_end = iw.min(dw - dx);
                                let row_start = 0.max(-dy);
                                let row_end = ih.min(dh - dy);
                                if col_end > col_start && row_end > row_start {
                                    let c_count = (col_end - col_start) as usize;
                                    let src_col_off = (col_start as usize) * 4;
                                    let dst_col_off = ((dx + col_start) as usize) * 4;
                                    let dst_stride = (dw as usize) * 4;
                                    for row in row_start..row_end {
                                        let row_off = (row as usize) * stride + src_col_off;
                                        let byte_len = c_count * 4;
                                        if row_off + byte_len > img_data.len() {
                                            break;
                                        }
                                        let d_off = ((dy + row) as usize) * dst_stride + dst_col_off;
                                        if d_off + byte_len > d.pixels.len() {
                                            break;
                                        }
                                        let src_row = &img_data[row_off..row_off + byte_len];
                                        let dst_row = &mut d.pixels[d_off..d_off + byte_len];
                                        for (sp, dp) in src_row.chunks_exact(4).zip(dst_row.chunks_exact_mut(4)) {
                                            dp[0] = sp[2]; // R
                                            dp[1] = sp[1]; // G
                                            dp[2] = sp[0]; // B
                                            dp[3] = 255;   // A
                                        }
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
                73 => {
                    // GetImage -> return ZPixmap BGRA bytes from drawable
                    if payload.len() >= 16 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gx = read_i16(&payload[4..6], big_endian) as i32;
                        let gy = read_i16(&payload[6..8], big_endian) as i32;
                        let gw = read_u16(&payload[8..10], big_endian).clamp(1, 2048) as usize;
                        let gh = read_u16(&payload[10..12], big_endian).clamp(1, 2048) as usize;
                        let mut data = vec![0u8; gw * gh * 4];
                        if let Some(d) = w.drawables.get(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            for row in 0..gh {
                                let sy = gy + (row as i32);
                                if sy < 0 || sy >= dh {
                                    continue;
                                }
                                for col in 0..gw {
                                    let sx = gx + (col as i32);
                                    if sx < 0 || sx >= dw {
                                        continue;
                                    }
                                    let si = ((sy as usize) * (d.width as usize) + (sx as usize)) * 4;
                                    let di = (row * gw + col) * 4;
                                    data[di] = d.pixels[si + 2];     // B
                                    data[di + 1] = d.pixels[si + 1]; // G
                                    data[di + 2] = d.pixels[si];     // R
                                    data[di + 3] = 255;
                                }
                            }
                        }
                        let mut rep = make_reply_header(seq, 24, (data.len() / 4) as u32, big_endian).to_vec();
                        write_u32(&mut rep[8..12], ROOT_VISUAL_24, big_endian);
                        rep.extend_from_slice(&data);
                        reply_bytes = Some(rep);
                    }
                }
                75 | 77 => {
                    // PolyText16 (75) / ImageText16 (77) -> render 16-bit ASCII/Latin glyphs
                    if payload.len() >= 12 {
                        let did = read_u32(&payload[0..4], big_endian);
                        let gc_id = read_u32(&payload[4..8], big_endian);
                        let mut tx = read_i16(&payload[8..10], big_endian) as i32;
                        let ty = read_i16(&payload[10..12], big_endian) as i32;
                        let (fg, bg) = w
                            .gcs
                            .get(&gc_id)
                            .map(|g| (g.fg_pixel, g.bg_pixel))
                            .unwrap_or((0x00FF_FFFF, 0x0000_0000));
                        let (fr, fg_c, fb) = pixel_to_rgb(fg);
                        let (br, bg_c, bb) = pixel_to_rgb(bg);
                        if let Some(d) = w.drawables.get_mut(&did) {
                            let dw = d.width as i32;
                            let dh = d.height as i32;
                            if opcode == 77 {
                                let nchars = (detail as usize).min((payload.len() - 12) / 2);
                                let mut text = String::with_capacity(nchars);
                                for i in 0..nchars {
                                    let off = 12 + i * 2;
                                    let code = ((payload[off] as u16) << 8) | (payload[off + 1] as u16);
                                    text.push(if code >= 32 && code <= 126 { code as u8 as char } else { ' ' });
                                }
                                fill_rgba_rect(
                                    &mut d.pixels,
                                    dw,
                                    dh,
                                    tx,
                                    ty - 10,
                                    (text.len() as i32) * 7,
                                    13,
                                    (br, bg_c, bb, 255),
                                );
                                draw_ascii_text(&mut d.pixels, dw, dh, tx, ty - 8, &text, (fr, fg_c, fb));
                            } else {
                                let mut off = 12;
                                while off + 2 <= payload.len() {
                                    let item_len = payload[off] as usize;
                                    if item_len == 255 {
                                        off += 5;
                                        continue;
                                    }
                                    let delta = payload[off + 1] as i8 as i32;
                                    tx += delta;
                                    off += 2;
                                    let byte_len = item_len * 2;
                                    if off + byte_len > payload.len() {
                                        break;
                                    }
                                    let mut text = String::with_capacity(item_len);
                                    for i in 0..item_len {
                                        let code = ((payload[off + i * 2] as u16) << 8) | (payload[off + i * 2 + 1] as u16);
                                        text.push(if code >= 32 && code <= 126 { code as u8 as char } else { ' ' });
                                    }
                                    draw_ascii_text(&mut d.pixels, dw, dh, tx, ty - 8, &text, (fr, fg_c, fb));
                                    tx += (item_len as i32) * 7;
                                    off += byte_len;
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
                83 => {
                    // ListInstalledColormaps -> return [DEFAULT_COLORMAP_ID]
                    let mut rep = make_reply_header(seq, 0, 1, big_endian).to_vec();
                    write_u16(&mut rep[8..10], 1, big_endian);
                    let mut cm = [0u8; 4];
                    write_u32(&mut cm, DEFAULT_COLORMAP_ID, big_endian);
                    rep.extend_from_slice(&cm);
                    reply_bytes = Some(rep);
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
                86 | 87 => {
                    // AllocColorCells (86) / AllocColorPlanes (87) -> empty reply
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                91 => {
                    // QueryColors -> decode 24-bit RGB pixels into XColor RGB16 list
                    if payload.len() >= 4 {
                        let count = (payload.len() - 4) / 4;
                        let mut rep = make_reply_header(seq, 0, (count * 2) as u32, big_endian).to_vec();
                        write_u16(&mut rep[8..10], count as u16, big_endian);
                        for i in 0..count {
                            let px = read_u32(&payload[4 + i * 4..8 + i * 4], big_endian);
                            let (r, g, b) = pixel_to_rgb(px);
                            let mut c8 = [0u8; 8];
                            write_u16(&mut c8[0..2], (r as u16) * 257, big_endian);
                            write_u16(&mut c8[2..4], (g as u16) * 257, big_endian);
                            write_u16(&mut c8[4..6], (b as u16) * 257, big_endian);
                            rep.extend_from_slice(&c8);
                        }
                        reply_bytes = Some(rep);
                    }
                }
                97 => {
                    // QueryBestSize -> echo requested width/height
                    let mut rep = make_reply_header(seq, 0, 0, big_endian);
                    if payload.len() >= 8 {
                        let bw = read_u16(&payload[4..6], big_endian).max(16);
                        let bh = read_u16(&payload[6..8], big_endian).max(16);
                        write_u16(&mut rep[8..10], bw, big_endian);
                        write_u16(&mut rep[10..12], bh, big_endian);
                    }
                    reply_bytes = Some(rep.to_vec());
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
                99 => {
                    // ListExtensions -> ["BIG-REQUESTS"]
                    let name = b"BIG-REQUESTS";
                    let mut body = Vec::with_capacity(16);
                    body.push(name.len() as u8);
                    body.extend_from_slice(name);
                    while body.len() % 4 != 0 {
                        body.push(0);
                    }
                    let mut rep = make_reply_header(seq, 1, (body.len() / 4) as u32, big_endian).to_vec();
                    rep.extend_from_slice(&body);
                    reply_bytes = Some(rep);
                }
                101 => {
                    // GetKeyboardMapping (special & modifier keycodes placed strictly outside ASCII 32..=126)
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
                                9 => (0xFF1B, 0xFF1B),   // Escape
                                22 => (0xFF08, 0xFF08),  // BackSpace
                                23 => (0xFF09, 0xFF09),  // Tab
                                24 => (0xFF0D, 0xFF0D),  // Return
                                127 => (0xFFFF, 0xFFFF), // Delete
                                128 => (0xFF50, 0xFF50), // Home
                                129 => (0xFF51, 0xFF51), // Left
                                130 => (0xFF52, 0xFF52), // Up
                                131 => (0xFF53, 0xFF53), // Right
                                132 => (0xFF54, 0xFF54), // Down
                                133 => (0xFF55, 0xFF55), // Page_Up
                                134 => (0xFF56, 0xFF56), // Page_Down
                                135 => (0xFF57, 0xFF57), // End
                                136 => (0xFFE1, 0xFFE1), // Shift_L
                                137 => (0xFFE3, 0xFFE3), // Control_L
                                138 => (0xFFE9, 0xFFE9), // Alt_L
                                139 => (0xFFEB, 0xFFEB), // Super_L (Win)
                                140 => (0xFFEC, 0xFFEC), // Super_R (Win)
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
                103 => {
                    // GetKeyboardControl -> 52-byte reply (32 + 20 extra = 5 words)
                    let mut rep = make_reply_header(seq, 1, 5, big_endian).to_vec();
                    rep.extend_from_slice(&[0u8; 20]);
                    reply_bytes = Some(rep);
                }
                106 => {
                    // GetPointerControl -> 1/1 accel, threshold 4
                    let mut rep = make_reply_header(seq, 0, 0, big_endian);
                    write_u16(&mut rep[8..10], 1, big_endian);
                    write_u16(&mut rep[10..12], 1, big_endian);
                    write_u16(&mut rep[12..14], 4, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                108 => {
                    // GetScreenSaver -> disabled
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                110 => {
                    // ListHosts -> access control disabled, 0 hosts
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                116 | 118 => {
                    // SetPointerMapping (116) / SetModifierMapping (118) -> Success (0)
                    let rep = make_reply_header(seq, 0, 0, big_endian);
                    reply_bytes = Some(rep.to_vec());
                }
                117 => {
                    // GetPointerMapping -> 7 buttons [1..7] (L/M/R + vertical & horizontal wheel 4/5/6/7)
                    let mut rep = make_reply_header(seq, 7, 2, big_endian).to_vec();
                    rep.extend_from_slice(&[1, 2, 3, 4, 5, 6, 7, 0]);
                    reply_bytes = Some(rep);
                }
                119 => {
                    // GetModifierMapping: Shift=136, Lock=0, Control=137, Mod1(Alt)=138
                    let mut rep = make_reply_header(seq, 1, 2, big_endian).to_vec();
                    rep.extend_from_slice(&[136, 0, 137, 138, 0, 0, 0, 0]);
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
            if let Some(pkt) = reply_bytes {
                if let Some(conn) = w.clients.get_mut(&client_id) {
                    if !conn.send_packet(&pkt) {
                        write_failed = true;
                    }
                }
            }
        }

        if write_failed {
            break;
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

static EXTERNAL_X11_BINARIES_CACHE: OnceLock<Vec<String>> = OnceLock::new();

pub fn detect_external_x11_binaries() -> Vec<String> {
    EXTERNAL_X11_BINARIES_CACHE
        .get_or_init(|| {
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
                    let mut cmd = {
                        use std::os::windows::process::CommandExt;
                        const CREATE_NO_WINDOW: u32 = 0x08000000;
                        let mut c = Command::new("where");
                        c.creation_flags(CREATE_NO_WINDOW);
                        c
                    };
                    #[cfg(not(target_os = "windows"))]
                    let mut cmd = Command::new("which");
                    if let Ok(out) = cmd.arg(cand).output() {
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
        })
        .clone()
}

/// Checks whether a local TCP port is already occupied by another process (e.g. MobaXterm XWin / VcXsrv).
/// Critical on Windows WinSock2 where `TcpListener::bind(("127.0.0.1", port))` can succeed even while
/// another server is bound to `0.0.0.0:port`, causing split-brain X11 connection hijacking and frozen windows.
fn is_local_tcp_port_occupied(port: u16) -> bool {
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(80)).is_ok()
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
        for d in start_d..(start_d + 20) {
            let port = 6000 + d;
            // Skip ports already occupied by an external X server (e.g. MobaXterm XWin_MobaX.exe / VcXsrv)
            // so Windows WinSock2 never creates a dual-listener split-brain on 127.0.0.1 vs 0.0.0.0.
            if is_local_tcp_port_occupied(port) {
                continue;
            }
            if let Ok(l) = TcpListener::bind(("127.0.0.1", port)) {
                bound = Some((d, l));
                break;
            }
        }
        let (display_num, listener) =
            bound.ok_or_else(|| "Unable to bind a free local X11 TCP port (6000-6019)".to_string())?;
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

        // Compositor emitter thread (~60 fps adaptive pacing when dirty, lock-free PNG encoding + hash cache)
        let alive_comp = Arc::clone(&alive);
        let world_comp = Arc::clone(&world);
        let app_comp = app.clone();
        std::thread::spawn(move || {
            let mut png_cache: HashMap<u32, (u64, String)> = HashMap::new();
            let mut sleep_ms: u64 = 12;
            while alive_comp.load(Ordering::SeqCst) {
                if sleep_ms > 0 {
                    std::thread::sleep(Duration::from_millis(sleep_ms));
                }
                let frame_start = Instant::now();
                // Phase 1: fast raw snapshot under the mutex (<0.3ms), then immediately release lock
                // so incoming X11 protocol requests & mouse/keyboard/wheel events never stall!
                let snap_opt = {
                    let mut w = world_comp.lock().unwrap_or_else(|e| e.into_inner());
                    if w.dirty {
                        w.dirty = false;
                        Some((
                            w.screen_w,
                            w.screen_h,
                            w.snapshot_window_layers(),
                            w.summaries(),
                            w.clients.len(),
                        ))
                    } else {
                        None
                    }
                };
                // Phase 2: lock-free FNV-1a pixel hash + cached fast PNG + Base64 encoding
                if let Some((screen_w, screen_h, snaps, windows, connected_clients)) = snap_opt {
                    let mut live_ids: Vec<u32> = Vec::with_capacity(snaps.len());
                    let mut layers: Vec<X11WindowLayer> = Vec::with_capacity(snaps.len());
                    for s in snaps {
                        live_ids.push(s.id);
                        let hash = fast_pixel_hash(s.width, s.height, &s.rgba);
                        let png_base64 = if let Some((cached_h, cached_b64)) = png_cache.get(&s.id) {
                            if *cached_h == hash {
                                cached_b64.clone()
                            } else {
                                let png = encode_rgba_png_fast(s.width as u32, s.height as u32, &s.rgba);
                                let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
                                png_cache.insert(s.id, (hash, b64.clone()));
                                b64
                            }
                        } else {
                            let png = encode_rgba_png_fast(s.width as u32, s.height as u32, &s.rgba);
                            let b64 = base64::engine::general_purpose::STANDARD.encode(&png);
                            png_cache.insert(s.id, (hash, b64.clone()));
                            b64
                        };
                        layers.push(X11WindowLayer {
                            id: s.id,
                            title: s.title,
                            x: s.x,
                            y: s.y,
                            width: s.width,
                            height: s.height,
                            override_redirect: s.override_redirect,
                            focused: s.focused,
                            png_base64,
                        });
                    }
                    png_cache.retain(|id, _| live_ids.contains(id));
                    let _ = app_comp.emit(
                        "x11-frame",
                        X11FramePayload {
                            width: screen_w,
                            height: screen_h,
                            layers,
                            windows,
                            connected_clients,
                        },
                    );
                    let elapsed_ms = frame_start.elapsed().as_millis() as u64;
                    sleep_ms = 16u64.saturating_sub(elapsed_ms).max(2);
                } else {
                    sleep_ms = 10;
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
        let start_d = display_num.unwrap_or(0);
        let mut d = start_d;
        for cand in start_d..(start_d + 20) {
            if !is_local_tcp_port_occupied(6000 + cand) {
                d = cand;
                break;
            }
        }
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

        let hit = w.hit_test_window(x as i32, y as i32);
        let hit_wid = match hit {
            Some((wid, _, _, false, false)) => wid,
            _ => 0,
        };

        // Deliver full X11R6 hierarchical LeaveNotify (8) / EnterNotify (7) across the ancestor chain
        // whenever the hovered window changes so GTK3/Firefox sets `toplevel_under_pointer` on `GtkWindow`
        // and routes GDK_MOTION_NOTIFY (hover) & GDK_SCROLL (wheel) to `MozContainer` & popup menus!
        if hit_wid != w.hovered_window {
            w.transition_pointer_hover(hit_wid, 0, x, y);
        }

        // Resolve target window (respect active X11 GrabPointer for popup menus, plus implicit grab during clicks)
        let (target_wid, lx, ly) = if let Some((grab_wid, owner_events)) = w.active_pointer_grab {
            let grab_client = w.drawables.get(&grab_wid).map(|d| d.owner_client).unwrap_or(0);
            let same_client_hit = match hit {
                Some((wid, hlx, hly, false, false)) => {
                    let is_same_client = w
                        .drawables
                        .get(&wid)
                        .map(|d| d.owner_client == grab_client)
                        .unwrap_or(false);
                    let is_popup = w
                        .drawables
                        .get(&w.top_level_ancestor(wid))
                        .map(|d| d.override_redirect)
                        .unwrap_or(false);
                    if is_same_client && (owner_events || is_popup) {
                        Some((wid, hlx, hly))
                    } else {
                        None
                    }
                }
                _ => None,
            };
            if let Some((wid, hlx, hly)) = same_client_hit {
                (wid, hlx, hly)
            } else if w.drawables.contains_key(&grab_wid) {
                let (gx, gy) = w.window_abs_origin(grab_wid);
                (grab_wid, x as i32 - gx, y as i32 - gy)
            } else {
                w.active_pointer_grab = None;
                return;
            }
        } else {
            match hit {
                Some((wid, hlx, hly, on_tb, on_close)) => {
                    if kind == "down" {
                        // Raise top-level window to front & deliver FocusIn + WM_TAKE_FOCUS
                        let root_anc = w.top_level_ancestor(wid);
                        let is_or = w.drawables.get(&root_anc).map(|d| d.override_redirect).unwrap_or(false);
                        if let Some(pos) = w.window_z_order.iter().position(|&id| id == root_anc) {
                            w.window_z_order.remove(pos);
                            w.window_z_order.push(root_anc);
                        }
                        if !is_or {
                            w.set_focus(wid);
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
                        w.grabbed_window = Some(wid);
                    }
                    if kind == "up" {
                        if let Some(grab_wid) = w.grabbed_window.take() {
                            if grab_wid != wid && w.drawables.contains_key(&grab_wid) {
                                let (gx, gy) = w.window_abs_origin(grab_wid);
                                (grab_wid, x as i32 - gx, y as i32 - gy)
                            } else {
                                (wid, hlx, hly)
                            }
                        } else {
                            (wid, hlx, hly)
                        }
                    } else {
                        (wid, hlx, hly)
                    }
                }
                None => {
                    if kind == "up" {
                        if let Some(grab_wid) = w.grabbed_window.take() {
                            let (gx, gy) = w.window_abs_origin(grab_wid);
                            (grab_wid, x as i32 - gx, y as i32 - gy)
                        } else {
                            w.button_mask = 0;
                            return;
                        }
                    } else {
                        return;
                    }
                }
            }
        };

        // Atomic scroll wheel (Buttons 4/5/6/7): deliver ButtonPress + ButtonRelease in strict order
        // without stealing focus or mutating persistent button grabs.
        if kind == "wheel" {
            let needed_mask: u32 = 1 << 2; // ButtonPressMask
            let (event_wid, child_wid, ev_lx, ev_ly) =
                if let Some((ew, cw)) = w.resolve_event_target(target_wid, needed_mask) {
                    if ew == target_wid {
                        (ew, cw, lx, ly)
                    } else {
                        let (ax, ay) = w.window_abs_origin(ew);
                        (ew, cw, (x as i32) - ax, (y as i32) - ay)
                    }
                } else {
                    (target_wid, 0, lx, ly)
                };
            let client_id = match w.drawables.get(&event_wid) {
                Some(d) => d.owner_client,
                None => return,
            };
            let px = w.pointer_x;
            let py = w.pointer_y;
            let ts = w.now_ms();
            let base_mask = w.button_mask;
            let wheel_mask = match button {
                4 => 1 << 11, // Button4Mask
                5 => 1 << 12, // Button5Mask
                _ => 0,
            };
            if let Some(conn) = w.clients.get_mut(&client_id) {
                for (code, st) in [(4u8, base_mask), (5u8, base_mask | wheel_mask)] {
                    let mut ev = [0u8; 32];
                    ev[0] = code;
                    ev[1] = button.max(4);
                    write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
                    write_u32(&mut ev[4..8], ts, conn.big_endian);
                    write_u32(&mut ev[8..12], ROOT_WINDOW_ID, conn.big_endian);
                    write_u32(&mut ev[12..16], event_wid, conn.big_endian);
                    write_u32(&mut ev[16..20], child_wid, conn.big_endian);
                    write_i16(&mut ev[20..22], px, conn.big_endian);
                    write_i16(&mut ev[22..24], py, conn.big_endian);
                    write_i16(&mut ev[24..26], ev_lx as i16, conn.big_endian);
                    write_i16(&mut ev[26..28], ev_ly as i16, conn.big_endian);
                    write_u16(&mut ev[28..30], st, conn.big_endian);
                    ev[30] = 1; // same-screen
                    conn.send_packet(&ev);
                }
            }
            return;
        }

        let bit = match button {
            1 => 1 << 8,
            2 => 1 << 9,
            3 => 1 << 10,
            4 => 1 << 11,
            5 => 1 << 12,
            _ => 0,
        };
        // X11R6 specification: ButtonPress/ButtonRelease carry the modifier+button mask *prior* to the event!
        let state_before = w.button_mask;
        if kind == "down" {
            w.button_mask |= bit;
        } else if kind == "up" {
            w.button_mask &= !bit;
        }

        // X11R6 Event Propagation: if the deepest child under the pointer did not select this event
        // (common in GTK3/Firefox internal subwindows), propagate up to the first interested ancestor!
        // Strictly per X11R6 spec: only match Button*MotionMask when the corresponding button is held,
        // so hover MotionNotify (button_mask == 0) is never swallowed by a drag-only child window.
        let needed_mask: u32 = match kind {
            "down" => 1 << 2,  // ButtonPressMask
            "up" => 1 << 3,    // ButtonReleaseMask
            _ => {
                let mut m: u32 = (1 << 6) | (1 << 7); // PointerMotionMask | PointerMotionHintMask
                if (w.button_mask & 0x1F00) != 0 {
                    m |= 1 << 13; // ButtonMotionMask
                    if (w.button_mask & (1 << 8)) != 0 {
                        m |= 1 << 8; // Button1MotionMask
                    }
                    if (w.button_mask & (1 << 9)) != 0 {
                        m |= 1 << 9; // Button2MotionMask
                    }
                    if (w.button_mask & (1 << 10)) != 0 {
                        m |= 1 << 10; // Button3MotionMask
                    }
                }
                m
            }
        };
        let (event_wid, child_wid, ev_lx, ev_ly) = if let Some((ew, cw)) = w.resolve_event_target(target_wid, needed_mask) {
            if ew == target_wid {
                (ew, cw, lx, ly)
            } else {
                let (ax, ay) = w.window_abs_origin(ew);
                (ew, cw, (x as i32) - ax, (y as i32) - ay)
            }
        } else {
            (target_wid, 0, lx, ly)
        };

        let client_id = match w.drawables.get(&event_wid) {
            Some(d) => d.owner_client,
            None => return,
        };
        let px = w.pointer_x;
        let py = w.pointer_y;
        let ts = w.now_ms();
        if let Some(conn) = w.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = match kind {
                "down" => 4, // ButtonPress
                "up" => 5,   // ButtonRelease
                _ => 6,      // MotionNotify
            };
            ev[1] = if kind == "move" { 0 } else { button.max(1) };
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], ts, conn.big_endian);
            write_u32(&mut ev[8..12], ROOT_WINDOW_ID, conn.big_endian);
            write_u32(&mut ev[12..16], event_wid, conn.big_endian);
            write_u32(&mut ev[16..20], child_wid, conn.big_endian);
            write_i16(&mut ev[20..22], px, conn.big_endian);
            write_i16(&mut ev[22..24], py, conn.big_endian);
            write_i16(&mut ev[24..26], ev_lx as i16, conn.big_endian);
            write_i16(&mut ev[26..28], ev_ly as i16, conn.big_endian);
            write_u16(&mut ev[28..30], state_before, conn.big_endian);
            ev[30] = 1; // same-screen
            conn.send_packet(&ev);
        }
    }

    pub fn inject_key(&self, keysym: u32, pressed: bool, modifiers: u16) {
        let guard = self.embedded.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rt) = guard.as_ref() else {
            return;
        };
        let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
        let needed_mask: u32 = if pressed { 1 << 0 } else { 1 << 1 }; // KeyPressMask / KeyReleaseMask
        let (target_wid, child_wid) = w
            .resolve_event_target(w.focused_window, needed_mask)
            .unwrap_or((w.focused_window, 0));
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
                0xFF1B => 9,   // Escape
                0xFF08 => 22,  // BackSpace
                0xFF09 => 23,  // Tab
                0xFF0D => 24,  // Return
                0xFFFF => 127, // Delete
                0xFF50 => 128, // Home
                0xFF51 => 129, // Left
                0xFF52 => 130, // Up
                0xFF53 => 131, // Right
                0xFF54 => 132, // Down
                0xFF55 => 133, // Page_Up
                0xFF56 => 134, // Page_Down
                0xFF57 => 135, // End
                0xFFE1 | 0xFFE2 => 136, // Shift_L / Shift_R
                0xFFE3 | 0xFFE4 => 137, // Control_L / Control_R
                0xFFE9 | 0xFFEA => 138, // Alt_L / Alt_R
                0xFFEB => 139,          // Super_L (Win)
                0xFFEC => 140,          // Super_R (Win)
                _ => return,
            }
        };
        let px = w.pointer_x;
        let py = w.pointer_y;
        let (ax, ay) = w.window_abs_origin(target_wid);
        let lx = (px as i32 - ax) as i16;
        let ly = (py as i32 - ay) as i16;
        let ts = w.now_ms();
        let mut state_mask = w.button_mask | modifiers;
        if (b'A'..=b'Z').contains(&(keysym as u8)) {
            state_mask |= 1; // ShiftMask
        }
        if let Some(conn) = w.clients.get_mut(&client_id) {
            let mut ev = [0u8; 32];
            ev[0] = if pressed { 2 } else { 3 }; // KeyPress / KeyRelease
            ev[1] = keycode;
            write_u16(&mut ev[2..4], conn.last_seq, conn.big_endian);
            write_u32(&mut ev[4..8], ts, conn.big_endian);
            write_u32(&mut ev[8..12], ROOT_WINDOW_ID, conn.big_endian);
            write_u32(&mut ev[12..16], target_wid, conn.big_endian);
            write_u32(&mut ev[16..20], child_wid, conn.big_endian);
            write_i16(&mut ev[20..22], px, conn.big_endian);
            write_i16(&mut ev[22..24], py, conn.big_endian);
            write_i16(&mut ev[24..26], lx, conn.big_endian);
            write_i16(&mut ev[26..28], ly, conn.big_endian);
            write_u16(&mut ev[28..30], state_mask, conn.big_endian);
            ev[30] = 1;
            conn.send_packet(&ev);
        }
    }

    pub fn resize_screen(&self, width: u16, height: u16) {
        let guard = self.embedded.lock().unwrap_or_else(|e| e.into_inner());
        let Some(rt) = guard.as_ref() else {
            return;
        };
        let nw = (width.clamp(640, 3840) / 2) * 2;
        let nh = (height.clamp(480, 2160) / 2) * 2;
        let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
        if w.screen_w == nw && w.screen_h == nh {
            return;
        }
        w.screen_w = nw;
        w.screen_h = nh;
        if let Some(root) = w.drawables.get_mut(&ROOT_WINDOW_ID) {
            root.resize(nw, nh);
        }
        w.dirty = true;
    }

    /// Zero-cost lock-only check for an active X11 display endpoint (never spawns external commands
    /// or clones window summaries — safe to call on the hot SSH command execution path).
    pub fn active_display_env(&self) -> Option<String> {
        if let Some(rt) = self.embedded.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            if rt.alive.load(Ordering::Relaxed) {
                return Some(format!("127.0.0.1:{}.0", rt.display_num));
            }
        }
        let mut ext_guard = self.external.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(ext) = ext_guard.as_mut() {
            if matches!(ext.child.try_wait(), Ok(None)) {
                return Some(format!("127.0.0.1:{}.0", ext.display_num));
            } else {
                *ext_guard = None;
                set_active_x11_display_env(None);
            }
        }
        None
    }

    pub fn request_refresh(&self) {
        if let Some(rt) = self.embedded.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let mut w = rt.world.lock().unwrap_or_else(|e| e.into_inner());
            w.dirty = true;
        }
    }
}

/// Ensures an X11 DISPLAY endpoint managed by Atermio is listening and ready when an SSH session
/// requests X11 forwarding. Never hijacks a third-party X server (e.g. MobaXterm's XWin_MobaX.exe)
/// on port 6000; if port 6000 is occupied, the built-in embedded server automatically binds a free
/// display (such as :1 / TCP 6001). Users who explicitly want a third-party X server can set
/// `x11_display` in SSH session settings or switch to External X Server mode.
pub fn ensure_x11_display_for_ssh(app: &AppHandle, mgr: &X11ServerManager) -> String {
    if let Some(disp) = mgr.active_display_env() {
        set_active_x11_display_env(Some(disp.clone()));
        return disp;
    }
    match mgr.start_embedded(app.clone(), Some(0), Some(1280), Some(800)) {
        Ok(started) => started.display_env,
        Err(_) => get_active_x11_display_env().unwrap_or_else(|| "127.0.0.1:0.0".to_string()),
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
pub fn x11_key_event(
    state: State<'_, X11ServerManager>,
    keysym: u32,
    pressed: bool,
    modifiers: Option<u16>,
) {
    state.inject_key(keysym, pressed, modifiers.unwrap_or(0));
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

#[tauri::command]
pub fn x11_resize_screen(state: State<'_, X11ServerManager>, width: u16, height: u16) {
    state.resize_screen(width, height);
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

    #[test]
    fn test_x11_event_sequence_matches_latest_request() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let world = Arc::new(Mutex::new(X11World::new(800, 600)));
        let alive = Arc::new(AtomicBool::new(true));

        let w_srv = Arc::clone(&world);
        let a_srv = Arc::clone(&alive);
        let srv_thread = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            handle_x11_client(stream, 1, w_srv, a_srv);
        });

        let mut cli = TcpStream::connect(addr).unwrap();
        cli.set_read_timeout(Some(Duration::from_secs(2))).unwrap();

        // 1. Send LSBFirst X11 connection setup (no auth)
        let setup_req: [u8; 12] = [b'l', 0, 11, 0, 0, 0, 0, 0, 0, 0, 0, 0];
        cli.write_all(&setup_req).unwrap();
        let mut setup_hdr = [0u8; 8];
        cli.read_exact(&mut setup_hdr).unwrap();
        assert_eq!(setup_hdr[0], 1);
        let body_len = u16::from_le_bytes([setup_hdr[6], setup_hdr[7]]) as usize * 4;
        let mut setup_body = vec![0u8; body_len];
        cli.read_exact(&mut setup_body).unwrap();

        // 2. Seq 1: NoOperation (opcode 127, 1 word)
        cli.write_all(&[127, 0, 1, 0]).unwrap();
        // 3. Seq 2: CreateWindow (opcode 1, 8 words = 32 bytes, wid=0x00200001)
        let mut create_win = [0u8; 32];
        create_win[0] = 1;
        create_win[1] = 24;
        create_win[2..4].copy_from_slice(&8u16.to_le_bytes());
        create_win[4..8].copy_from_slice(&0x0020_0001u32.to_le_bytes());
        create_win[8..12].copy_from_slice(&ROOT_WINDOW_ID.to_le_bytes());
        create_win[16..18].copy_from_slice(&200u16.to_le_bytes());
        create_win[18..20].copy_from_slice(&150u16.to_le_bytes());
        cli.write_all(&create_win).unwrap();
        // 4. Seq 3: MapWindow (opcode 8, 2 words = 8 bytes)
        let mut map_win = [0u8; 8];
        map_win[0] = 8;
        map_win[2..4].copy_from_slice(&2u16.to_le_bytes());
        map_win[4..8].copy_from_slice(&0x0020_0001u32.to_le_bytes());
        cli.write_all(&map_win).unwrap();
        cli.flush().unwrap();

        // Expect MapNotify (19) and Expose (12) BOTH with seq == 3 (never hardcoded 1!)
        let mut ev1 = [0u8; 32];
        cli.read_exact(&mut ev1).unwrap();
        assert_eq!(ev1[0], 19);
        assert_eq!(u16::from_le_bytes([ev1[2], ev1[3]]), 3);

        let mut ev2 = [0u8; 32];
        cli.read_exact(&mut ev2).unwrap();
        assert_eq!(ev2[0], 12);
        assert_eq!(u16::from_le_bytes([ev2[2], ev2[3]]), 3);

        alive.store(false, Ordering::SeqCst);
        drop(cli);
        let _ = srv_thread.join();
    }

    #[test]
    fn test_x11_event_propagation_to_ancestor() {
        let mut world = X11World::new(1280, 800);
        let mut top = X11Drawable::new_window(100, ROOT_WINDOW_ID, 0, 0, 800, 600, 24, 1, 0x00FF_FFFF);
        top.mapped = true;
        top.event_mask = 1 << 2; // ButtonPressMask on top-level
        let mut child = X11Drawable::new_window(101, 100, 10, 10, 780, 580, 24, 1, 0x00FF_FFFF);
        child.mapped = true;
        child.event_mask = 0; // GTK3-style internal child without ButtonPressMask
        world.drawables.insert(100, top);
        world.drawables.insert(101, child);

        // ButtonPress on child (101) must propagate up to top (100) with child = 101
        assert_eq!(world.resolve_event_target(101, 1 << 2), Some((100, 101)));
    }

    #[test]
    fn test_x11_gtk3_hierarchical_enter_notify_and_query_pointer() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let srv_handle = std::thread::spawn(move || listener.accept().unwrap().0);
        let mut client_rx = TcpStream::connect(("127.0.0.1", port)).unwrap();
        client_rx.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let srv_tx = srv_handle.join().unwrap();

        let mut world = X11World::new(1280, 800);
        world.clients.insert(
            1,
            X11ClientConn {
                stream: srv_tx,
                big_endian: false,
                last_seq: 9,
            },
        );

        let mut top = X11Drawable::new_window(200, ROOT_WINDOW_ID, 20, 20, 1000, 700, 24, 1, 0x00FF_FFFF);
        top.mapped = true;
        top.event_mask = (1 << 4) | (1 << 5); // EnterWindowMask | LeaveWindowMask
        let mut moz_child = X11Drawable::new_window(201, 200, 0, 0, 1000, 700, 24, 1, 0x00FF_FFFF);
        moz_child.mapped = true;
        moz_child.event_mask = (1 << 4) | (1 << 5) | (1 << 6); // Enter | Leave | PointerMotion
        world.drawables.insert(200, top);
        world.drawables.insert(201, moz_child);
        world.window_z_order.push(200);
        world.window_z_order.push(201);

        // QueryPointer helper must resolve direct child at both Root (200) and Toplevel (201)
        assert_eq!(world.direct_child_containing(ROOT_WINDOW_ID, 201), 200);
        assert_eq!(world.direct_child_containing(200, 201), 201);

        // Entering `moz_child` (201) from Root (0) MUST first deliver EnterNotify (NotifyNonlinearVirtual=4)
        // to `top` (200, subwindow=201) so GTK3 sets `toplevel_under_pointer`, followed by EnterNotify
        // (NotifyNonlinear=3) to `moz_child` (201, subwindow=0).
        world.transition_pointer_hover(201, 0, 300, 300);

        let mut ev_top = [0u8; 32];
        client_rx.read_exact(&mut ev_top).unwrap();
        assert_eq!(ev_top[0], 7); // EnterNotify
        assert_eq!(ev_top[1], 4); // NotifyNonlinearVirtual
        assert_eq!(u32::from_le_bytes([ev_top[12], ev_top[13], ev_top[14], ev_top[15]]), 200);
        assert_eq!(u32::from_le_bytes([ev_top[16], ev_top[17], ev_top[18], ev_top[19]]), 201);

        let mut ev_child = [0u8; 32];
        client_rx.read_exact(&mut ev_child).unwrap();
        assert_eq!(ev_child[0], 7); // EnterNotify
        assert_eq!(ev_child[1], 3); // NotifyNonlinear
        assert_eq!(u32::from_le_bytes([ev_child[12], ev_child[13], ev_child[14], ev_child[15]]), 201);
        assert_eq!(u32::from_le_bytes([ev_child[16], ev_child[17], ev_child[18], ev_child[19]]), 0);
    }
}
