mod capture;
mod input;
mod protocol;
mod uia;
mod win32;

use protocol::{Bounds, ExpectedForeground, Request, Response};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::time::Instant;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
};
use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};
use windows::Win32::UI::HiDpi::{
    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
};

fn parse_expected_fg(params: &Value) -> Option<ExpectedForeground> {
    let v = params.get("expectedForeground")?;
    if v.is_null() {
        return None;
    }
    serde_json::from_value(v.clone()).ok()
}

fn handle_request(req: Request, automation: &IUIAutomation, capturer: &mut capture::ScreenCapturer) -> Response {
    let id = req.id;
    let p = &req.params;
    match req.method.as_str() {
        "ping" => Response::ok(
            id,
            json!({
                "backend": "windows-native",
                "version": env!("CARGO_PKG_VERSION"),
                "pid": std::process::id(),
                "features": ["dxgi-dirty-rects", "pinned-scroll", "atomic-toctou"],
            }),
        ),
        "get_foreground" => {
            let t0 = Instant::now();
            let fg = win32::get_foreground_raw();
            Response::ok(
                id,
                json!({
                    "hwnd": fg.hwnd,
                    "pid": fg.pid,
                    "appName": fg.app_name,
                    "windowTitle": fg.window_title,
                    "bounds": fg.bounds,
                    "elapsedMs": t0.elapsed().as_secs_f64() * 1000.0,
                }),
            )
        }
        "get_display_info" => {
            let info = win32::get_display_info();
            Response::ok(id, serde_json::to_value(info).unwrap_or(Value::Null))
        }
        "observe_windows" => {
            let t0 = Instant::now();
            let limit = p.get("limit").and_then(|v| v.as_u64()).unwrap_or(24) as usize;
            let app = p.get("app").and_then(|v| v.as_str());
            let fg = win32::get_foreground_raw();
            let windows = win32::enumerate_windows(limit, app);
            Response::ok(
                id,
                json!({
                    "frontmostAppName": fg.app_name,
                    "frontmostWindowTitle": fg.window_title,
                    "frontmostPid": fg.pid,
                    "frontmostHwnd": fg.hwnd,
                    "windows": windows,
                    "elapsedMs": t0.elapsed().as_secs_f64() * 1000.0,
                }),
            )
        }
        "capture_uia" => {
            let pid = p.get("pid").and_then(|v| v.as_u64()).map(|n| n as u32);
            let max_depth = p.get("maxDepth").and_then(|v| v.as_u64()).unwrap_or(6) as usize;
            let max_nodes = p.get("maxNodes").and_then(|v| v.as_u64()).unwrap_or(120) as usize;
            match uia::capture_uia_tree(automation, pid, max_depth, max_nodes) {
                Ok(snap) => Response::ok(id, serde_json::to_value(snap).unwrap_or(Value::Null)),
                Err(err) => Response::err(id, "uia_capture_failed", err),
            }
        }
        "screenshot" => {
            let out_path = p.get("outPath").and_then(|v| v.as_str());
            let delta_only = p.get("deltaOnly").and_then(|v| v.as_bool()).unwrap_or(false);
            let last_digest = p.get("lastDigest").and_then(|v| v.as_str());
            let roi_bounds: Option<Bounds> = p
                .get("roiBounds")
                .filter(|v| !v.is_null())
                .and_then(|v| serde_json::from_value(v.clone()).ok());
            match capturer.capture_screen_png(out_path, delta_only, last_digest, roi_bounds.as_ref()) {
                Ok(res) => Response::ok(id, serde_json::to_value(res).unwrap_or(Value::Null)),
                Err(err) => Response::err(id, "screenshot_failed", err),
            }
        }
        "focus_app" => {
            let app = match p.get("app").and_then(|v| v.as_str()) {
                Some(a) if !a.trim().is_empty() => a,
                _ => return Response::err(id, "invalid_params", "focus_app requires app"),
            };
            let title = p.get("windowTitle").and_then(|v| v.as_str());
            match win32::focus_window(app, title) {
                Some(obs) => Response::ok(
                    id,
                    json!({ "performed": true, "observedForeground": obs }),
                ),
                None => Response::err(id, "window_not_found", format!("No window matched {app}")),
            }
        }
        "click" => {
            let x = match p.get("x").and_then(|v| v.as_f64()) {
                Some(v) => v,
                None => return Response::err(id, "invalid_params", "click requires numeric x"),
            };
            let y = match p.get("y").and_then(|v| v.as_f64()) {
                Some(v) => v,
                None => return Response::err(id, "invalid_params", "click requires numeric y"),
            };
            let button = p.get("button").and_then(|v| v.as_str()).unwrap_or("left");
            let count = p.get("clickCount").and_then(|v| v.as_u64()).unwrap_or(1) as u32;
            let expected = parse_expected_fg(p);
            match input::click_atomic(x, y, button, count, expected.as_ref()) {
                Ok((obs, elapsed_ms)) => Response::ok(
                    id,
                    json!({ "performed": true, "observedForeground": obs, "elapsedMs": elapsed_ms }),
                ),
                Err(e) => Response::err_with_result(
                    id,
                    e.code,
                    e.message,
                    json!({ "performed": false, "observedForeground": e.observed }),
                ),
            }
        }
        "type_text" => {
            let text = match p.get("text").and_then(|v| v.as_str()) {
                Some(t) => t,
                None => return Response::err(id, "invalid_params", "type_text requires text"),
            };
            let press_enter = p.get("pressEnter").and_then(|v| v.as_bool()).unwrap_or(false);
            let expected = parse_expected_fg(p);
            match input::type_text_atomic(text, press_enter, expected.as_ref()) {
                Ok((obs, elapsed_ms)) => Response::ok(
                    id,
                    json!({ "performed": true, "observedForeground": obs, "elapsedMs": elapsed_ms }),
                ),
                Err(e) => Response::err_with_result(
                    id,
                    e.code,
                    e.message,
                    json!({ "performed": false, "observedForeground": e.observed }),
                ),
            }
        }
        "press_keys" => {
            let keys: Vec<String> = match p.get("keys").and_then(|v| v.as_array()) {
                Some(arr) => arr.iter().filter_map(|v| v.as_str().map(String::from)).collect(),
                None => return Response::err(id, "invalid_params", "press_keys requires keys array"),
            };
            let expected = parse_expected_fg(p);
            match input::press_keys_atomic(&keys, expected.as_ref()) {
                Ok((obs, elapsed_ms)) => Response::ok(
                    id,
                    json!({ "performed": true, "observedForeground": obs, "elapsedMs": elapsed_ms }),
                ),
                Err(e) => Response::err_with_result(
                    id,
                    e.code,
                    e.message,
                    json!({ "performed": false, "observedForeground": e.observed }),
                ),
            }
        }
        "scroll" => {
            let dx = p.get("deltaX").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let dy = p.get("deltaY").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
            let expected = parse_expected_fg(p);
            match input::scroll_atomic(dx, dy, expected.as_ref()) {
                Ok((obs, cursor_pinned, elapsed_ms)) => Response::ok(
                    id,
                    json!({
                        "performed": true,
                        "cursorPinned": cursor_pinned,
                        "observedForeground": obs,
                        "elapsedMs": elapsed_ms,
                    }),
                ),
                Err(e) => Response::err_with_result(
                    id,
                    e.code,
                    e.message,
                    json!({ "performed": false, "observedForeground": e.observed }),
                ),
            }
        }
        other => Response::err(id, "unknown_method", format!("Unknown method: {other}")),
    }
}

fn main() {
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let hr = CoInitializeEx(None, COINIT_MULTITHREADED);
        if hr.is_err() {
            eprintln!("[computer-use-native] CoInitializeEx warning: {hr:?}");
        }
    }
    let automation: IUIAutomation = unsafe {
        CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
            .expect("Failed to initialize Windows CUIAutomation")
    };

    let mut capturer = capture::ScreenCapturer::new();
    let stdin = io::stdin();
    let mut stdout = io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Request>(trimmed) {
            Ok(req) => handle_request(req, &automation, &mut capturer),
            Err(err) => Response::err(Value::Null, "parse_error", format!("Invalid JSON request: {err}")),
        };
        if let Ok(json_line) = serde_json::to_string(&resp) {
            let _ = writeln!(stdout, "{json_line}");
            let _ = stdout.flush();
        }
    }
}
