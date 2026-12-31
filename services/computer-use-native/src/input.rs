use crate::protocol::{foreground_matches, Bounds, ExpectedForeground, ForegroundInfo};
use crate::win32::get_foreground_raw;
use std::time::Instant;
use windows::Win32::Foundation::POINT;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYEVENTF_KEYUP,
    KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE,
    MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DELETE, VK_DOWN, VK_END, VK_ESCAPE, VK_HOME,
    VK_LEFT, VK_MENU, VK_NEXT, VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetCursorPos, GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
};

pub struct InputError {
    pub code: &'static str,
    pub message: String,
    pub observed: ForegroundInfo,
}

fn verify_foreground(expected: Option<&ExpectedForeground>) -> Result<ForegroundInfo, InputError> {
    let observed = get_foreground_raw();
    if let Some(exp) = expected {
        if !foreground_matches(&observed, exp) {
            return Err(InputError {
                code: "foreground_changed_toctou",
                message: format!(
                    "Foreground changed before input injection (observed app={}, title={})",
                    observed.app_name, observed.window_title
                ),
                observed,
            });
        }
    }
    Ok(observed)
}

fn normalize_virtual_coords(x: f64, y: f64) -> (i32, i32) {
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN) as f64;
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN) as f64;
        let vw = (GetSystemMetrics(SM_CXVIRTUALSCREEN) - 1).max(1) as f64;
        let vh = (GetSystemMetrics(SM_CYVIRTUALSCREEN) - 1).max(1) as f64;
        let nx = (((x - vx) / vw) * 65535.0).round().clamp(0.0, 65535.0) as i32;
        let ny = (((y - vy) / vh) * 65535.0).round().clamp(0.0, 65535.0) as i32;
        (nx, ny)
    }
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: windows::Win32::UI::Input::KeyboardAndMouse::MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT { dx, dy, mouseData: mouse_data, dwFlags: flags, time: 0, dwExtraInfo: 0 },
        },
    }
}

fn send_inputs(inputs: &[INPUT]) -> Result<(), String> {
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(format!("SendInput sent {sent}/{} events", inputs.len()));
    }
    Ok(())
}

pub fn click_atomic(
    x: f64,
    y: f64,
    button: &str,
    click_count: u32,
    expected: Option<&ExpectedForeground>,
) -> Result<(ForegroundInfo, f64), InputError> {
    let t0 = Instant::now();
    // Atomic check right before SendInput!
    let obs = verify_foreground(expected)?;
    let (nx, ny) = normalize_virtual_coords(x, y);
    let (down, up) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    let mut seq = Vec::with_capacity(1 + click_count.clamp(1, 3) as usize * 2);
    seq.push(mouse_input(nx, ny, 0, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
    for _ in 0..click_count.clamp(1, 3) {
        seq.push(mouse_input(nx, ny, 0, down | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
        seq.push(mouse_input(nx, ny, 0, up | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK));
    }
    if let Err(msg) = send_inputs(&seq) {
        return Err(InputError { code: "send_input_failed", message: msg, observed: obs });
    }
    Ok((obs, t0.elapsed().as_secs_f64() * 1000.0))
}

pub fn type_text_atomic(
    text: &str,
    press_enter: bool,
    expected: Option<&ExpectedForeground>,
) -> Result<(ForegroundInfo, f64), InputError> {
    let t0 = Instant::now();
    let obs = verify_foreground(expected)?;
    let mut seq = Vec::with_capacity(text.len() * 2 + 2);
    for code_unit in text.encode_utf16() {
        seq.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: code_unit,
                    dwFlags: KEYEVENTF_UNICODE,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
        seq.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: code_unit,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: 0,
                },
            },
        });
    }
    if press_enter {
        seq.push(vk_event(VK_RETURN, false));
        seq.push(vk_event(VK_RETURN, true));
    }
    if !seq.is_empty() {
        if let Err(msg) = send_inputs(&seq) {
            return Err(InputError { code: "send_input_failed", message: msg, observed: obs });
        }
    }
    Ok((obs, t0.elapsed().as_secs_f64() * 1000.0))
}

fn vk_event(vk: VIRTUAL_KEY, key_up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if key_up { KEYEVENTF_KEYUP } else { Default::default() },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

fn key_name_to_vk(name: &str) -> Option<VIRTUAL_KEY> {
    let lower = name.trim().to_ascii_lowercase();
    match lower.as_str() {
        "enter" | "return" => Some(VK_RETURN),
        "tab" => Some(VK_TAB),
        "escape" | "esc" => Some(VK_ESCAPE),
        "space" => Some(VK_SPACE),
        "backspace" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "up" | "arrowup" => Some(VK_UP),
        "down" | "arrowdown" => Some(VK_DOWN),
        "left" | "arrowleft" => Some(VK_LEFT),
        "right" | "arrowright" => Some(VK_RIGHT),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" => Some(VK_PRIOR),
        "pagedown" => Some(VK_NEXT),
        "ctrl" | "control" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "menu" => Some(VK_MENU),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0].to_ascii_uppercase();
            if b.is_ascii_alphanumeric() { Some(VIRTUAL_KEY(b as u16)) } else { None }
        }
        _ => None,
    }
}

pub fn press_keys_atomic(
    keys: &[String],
    expected: Option<&ExpectedForeground>,
) -> Result<(ForegroundInfo, f64), InputError> {
    let t0 = Instant::now();
    let obs = verify_foreground(expected)?;
    let mut vks = Vec::with_capacity(keys.len());
    for k in keys {
        let vk = key_name_to_vk(k).ok_or_else(|| InputError {
            code: "unsupported_key",
            message: format!("Unsupported key name: {k}"),
            observed: obs.clone(),
        })?;
        vks.push(vk);
    }
    let mut seq = Vec::with_capacity(vks.len() * 2);
    for &vk in &vks {
        seq.push(vk_event(vk, false));
    }
    for &vk in vks.iter().rev() {
        seq.push(vk_event(vk, true));
    }
    if !seq.is_empty() {
        if let Err(msg) = send_inputs(&seq) {
            return Err(InputError { code: "send_input_failed", message: msg, observed: obs });
        }
    }
    Ok((obs, t0.elapsed().as_secs_f64() * 1000.0))
}

pub fn point_in_bounds(x: i32, y: i32, bounds: &Bounds) -> bool {
    bounds.width > 0
        && bounds.height > 0
        && x >= bounds.x
        && x < bounds.x.saturating_add(bounds.width)
        && y >= bounds.y
        && y < bounds.y.saturating_add(bounds.height)
}

pub fn window_center_point(bounds: &Bounds) -> (f64, f64) {
    (
        bounds.x as f64 + (bounds.width as f64) * 0.5,
        bounds.y as f64 + (bounds.height as f64) * 0.5,
    )
}

pub fn scroll_atomic(
    delta_x: i32,
    delta_y: i32,
    expected: Option<&ExpectedForeground>,
) -> Result<(ForegroundInfo, bool, f64), InputError> {
    let t0 = Instant::now();
    let obs = verify_foreground(expected)?;
    let mut seq = Vec::with_capacity(3);
    let mut cursor_pinned = false;
    if obs.bounds.width > 0 && obs.bounds.height > 0 {
        let mut pt = POINT::default();
        let inside = unsafe { GetCursorPos(&mut pt).is_ok() }
            && point_in_bounds(pt.x, pt.y, &obs.bounds);
        if !inside {
            let (cx, cy) = window_center_point(&obs.bounds);
            let (nx, ny) = normalize_virtual_coords(cx, cy);
            seq.push(mouse_input(
                nx,
                ny,
                0,
                MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
            ));
        }
        cursor_pinned = true;
    }
    if delta_y != 0 {
        seq.push(mouse_input(0, 0, delta_y as u32, MOUSEEVENTF_WHEEL));
    }
    if delta_x != 0 {
        seq.push(mouse_input(0, 0, delta_x as u32, MOUSEEVENTF_HWHEEL));
    }
    if !seq.is_empty() {
        if let Err(msg) = send_inputs(&seq) {
            return Err(InputError { code: "send_input_failed", message: msg, observed: obs });
        }
    }
    Ok((obs, cursor_pinned, t0.elapsed().as_secs_f64() * 1000.0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn point_in_bounds_and_center_check_window_edges() {
        let b = Bounds { x: 100, y: 200, width: 400, height: 300 };
        assert!(point_in_bounds(100, 200, &b));
        assert!(point_in_bounds(499, 499, &b));
        assert!(!point_in_bounds(99, 200, &b));
        assert!(!point_in_bounds(500, 499, &b));
        assert!(!point_in_bounds(200, 500, &b));
        assert_eq!(window_center_point(&b), (300.0, 350.0));
        assert!(!point_in_bounds(0, 0, &Bounds { x: 0, y: 0, width: 0, height: 0 }));
    }
}
