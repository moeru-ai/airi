use crate::protocol::{Bounds, ForegroundInfo};
use serde::Serialize;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::Path;
use windows::core::PWSTR;
use windows::Win32::Foundation::{BOOL, CloseHandle, HWND, LPARAM, RECT};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW,
};
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumWindows, GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow,
    ShowWindow, SM_CXSCREEN, SM_CXVIRTUALSCREEN, SM_CYSCREEN, SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowRecord {
    pub id: String,
    pub hwnd: u64,
    pub pid: u32,
    pub app_name: String,
    pub title: String,
    pub bounds: Bounds,
    pub is_on_screen: bool,
    pub is_minimized: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorRecord {
    pub name: String,
    pub bounds: Bounds,
    pub work_area: Bounds,
    pub is_primary: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DisplayInfoPayload {
    pub width: i32,
    pub height: i32,
    pub virtual_x: i32,
    pub virtual_y: i32,
    pub virtual_width: i32,
    pub virtual_height: i32,
    pub scale_factor: f64,
    pub monitors: Vec<MonitorRecord>,
}

fn rect_to_bounds(r: RECT) -> Bounds {
    Bounds {
        x: r.left,
        y: r.top,
        width: (r.right - r.left).max(0),
        height: (r.bottom - r.top).max(0),
    }
}

pub fn get_window_title(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        String::from_utf16_lossy(&buf[..copied as usize])
    }
}

pub fn get_window_pid(hwnd: HWND) -> u32 {
    unsafe {
        let mut pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut pid));
        pid
    }
}

pub fn get_process_name(pid: u32) -> String {
    if pid == 0 {
        return "unknown".into();
    }
    unsafe {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            return "unknown".into();
        };
        let mut buf = vec![0u16; 1024];
        let mut size = buf.len() as u32;
        let ok = QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_WIN32,
            PWSTR(buf.as_mut_ptr()),
            &mut size,
        )
        .is_ok();
        let _ = CloseHandle(handle);
        if !ok || size == 0 {
            return "unknown".into();
        }
        let full = OsString::from_wide(&buf[..size as usize]).to_string_lossy().into_owned();
        Path::new(&full)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or(full)
    }
}

pub fn get_window_bounds(hwnd: HWND) -> Bounds {
    unsafe {
        let mut rect = RECT::default();
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&mut rect as *mut RECT).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
        .is_ok()
        {
            return rect_to_bounds(rect);
        }
        if GetWindowRect(hwnd, &mut rect).is_ok() {
            return rect_to_bounds(rect);
        }
        Bounds::default()
    }
}

fn is_window_cloaked(hwnd: HWND) -> bool {
    unsafe {
        let mut cloaked: u32 = 0;
        if DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
        .is_ok()
        {
            return cloaked != 0;
        }
        false
    }
}

pub fn get_foreground_raw() -> ForegroundInfo {
    unsafe {
        let hwnd = GetForegroundWindow();
        if hwnd.0.is_null() {
            return ForegroundInfo::default();
        }
        let pid = get_window_pid(hwnd);
        ForegroundInfo {
            hwnd: hwnd.0 as usize as u64,
            pid,
            app_name: get_process_name(pid),
            window_title: get_window_title(hwnd),
            bounds: get_window_bounds(hwnd),
        }
    }
}

pub fn get_display_info() -> DisplayInfoPayload {
    unsafe {
        let width = GetSystemMetrics(SM_CXSCREEN);
        let height = GetSystemMetrics(SM_CYSCREEN);
        let virtual_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let virtual_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let virtual_width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let virtual_height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        let dpi = GetDpiForSystem();
        let scale_factor = if dpi > 0 { dpi as f64 / 96.0 } else { 1.0 };

        let mut monitors: Vec<MonitorRecord> = Vec::new();
        let ptr = &mut monitors as *mut Vec<MonitorRecord>;
        unsafe extern "system" fn enum_mon(
            hmon: HMONITOR,
            _hdc: HDC,
            _lprect: *mut RECT,
            lparam: LPARAM,
        ) -> BOOL {
            let list = &mut *(lparam.0 as *mut Vec<MonitorRecord>);
            let mut info = MONITORINFOEXW::default();
            info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if GetMonitorInfoW(hmon, (&mut info as *mut MONITORINFOEXW).cast::<MONITORINFO>()).as_bool() {
                let end = info.szDevice.iter().position(|&c| c == 0).unwrap_or(info.szDevice.len());
                let name = String::from_utf16_lossy(&info.szDevice[..end]);
                let is_primary = (info.monitorInfo.dwFlags & 1) != 0;
                list.push(MonitorRecord {
                    name,
                    bounds: rect_to_bounds(info.monitorInfo.rcMonitor),
                    work_area: rect_to_bounds(info.monitorInfo.rcWork),
                    is_primary,
                });
            }
            BOOL(1)
        }
        let _ = EnumDisplayMonitors(None, None, Some(enum_mon), LPARAM(ptr as isize));

        DisplayInfoPayload {
            width,
            height,
            virtual_x,
            virtual_y,
            virtual_width,
            virtual_height,
            scale_factor,
            monitors,
        }
    }
}

pub fn enumerate_windows(limit: usize, app_filter: Option<&str>) -> Vec<WindowRecord> {
    struct Ctx {
        out: Vec<WindowRecord>,
        limit: usize,
        filter: Option<String>,
    }
    let mut ctx = Ctx {
        out: Vec::new(),
        limit: limit.max(1).min(200),
        filter: app_filter.map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()),
    };
    unsafe extern "system" fn enum_cb(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let ctx = &mut *(lparam.0 as *mut Ctx);
        if ctx.out.len() >= ctx.limit {
            return BOOL(0);
        }
        if !IsWindowVisible(hwnd).as_bool() || is_window_cloaked(hwnd) {
            return BOOL(1);
        }
        let title = get_window_title(hwnd);
        if title.trim().is_empty() {
            return BOOL(1);
        }
        let bounds = get_window_bounds(hwnd);
        let minimized = IsIconic(hwnd).as_bool();
        if !minimized && (bounds.width <= 0 || bounds.height <= 0) {
            return BOOL(1);
        }
        let pid = get_window_pid(hwnd);
        let app_name = get_process_name(pid);
        if let Some(ref needle) = ctx.filter {
            let hay_app = app_name.to_ascii_lowercase();
            let hay_title = title.to_lowercase();
            if !hay_app.contains(needle) && !hay_title.contains(needle) {
                return BOOL(1);
            }
        }
        let hwnd_u64 = hwnd.0 as usize as u64;
        ctx.out.push(WindowRecord {
            id: format!("hwnd:{hwnd_u64}"),
            hwnd: hwnd_u64,
            pid,
            app_name,
            title,
            bounds,
            is_on_screen: !minimized,
            is_minimized: minimized,
        });
        BOOL(1)
    }
    unsafe {
        let _ = EnumWindows(Some(enum_cb), LPARAM(&mut ctx as *mut Ctx as isize));
    }
    ctx.out
}

pub fn focus_window(app: &str, window_title: Option<&str>) -> Option<ForegroundInfo> {
    let candidates = enumerate_windows(64, Some(app));
    let title_needle = window_title.map(|t| t.trim().to_lowercase()).filter(|t| !t.is_empty());
    let target = candidates.into_iter().find(|w| {
        if let Some(ref needle) = title_needle {
            w.title.to_lowercase().contains(needle)
        } else {
            true
        }
    })?;
    unsafe {
        let hwnd = HWND(target.hwnd as usize as *mut core::ffi::c_void);
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = SetForegroundWindow(hwnd);
    }
    std::thread::sleep(std::time::Duration::from_millis(40));
    Some(get_foreground_raw())
}
