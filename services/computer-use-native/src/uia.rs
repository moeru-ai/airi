use crate::protocol::Bounds;
use crate::win32::{enumerate_windows, get_foreground_raw};
use serde::Serialize;
use std::time::Instant;
use windows::Win32::Foundation::HWND;
use windows::Win32::UI::Accessibility::{
    IUIAutomation, IUIAutomationElement, IUIAutomationTreeWalker, UIA_ButtonControlTypeId,
    UIA_CheckBoxControlTypeId, UIA_ComboBoxControlTypeId, UIA_DocumentControlTypeId,
    UIA_EditControlTypeId, UIA_HyperlinkControlTypeId, UIA_ImageControlTypeId,
    UIA_ListControlTypeId, UIA_ListItemControlTypeId, UIA_MenuBarControlTypeId,
    UIA_MenuControlTypeId, UIA_MenuItemControlTypeId, UIA_RadioButtonControlTypeId,
    UIA_SliderControlTypeId, UIA_TabControlTypeId, UIA_TabItemControlTypeId,
    UIA_TextControlTypeId, UIA_ToolBarControlTypeId, UIA_TreeControlTypeId,
    UIA_TreeItemControlTypeId, UIA_WindowControlTypeId,
};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaNode {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub automation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bounds: Option<Bounds>,
    pub enabled: bool,
    pub children: Vec<UiaNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UiaSnapshot {
    pub pid: u32,
    pub app_name: String,
    pub window_title: String,
    pub root: UiaNode,
    pub node_count: usize,
    pub truncated: bool,
    pub max_depth: usize,
    pub elapsed_ms: f64,
}

pub fn map_control_type_to_ax_role(control_type_id: i32) -> &'static str {
    if control_type_id == UIA_ButtonControlTypeId.0 {
        "AXButton"
    } else if control_type_id == UIA_EditControlTypeId.0 {
        "AXTextField"
    } else if control_type_id == UIA_DocumentControlTypeId.0 {
        "AXWebArea"
    } else if control_type_id == UIA_CheckBoxControlTypeId.0 {
        "AXCheckBox"
    } else if control_type_id == UIA_RadioButtonControlTypeId.0 {
        "AXRadioButton"
    } else if control_type_id == UIA_ComboBoxControlTypeId.0 {
        "AXComboBox"
    } else if control_type_id == UIA_HyperlinkControlTypeId.0 {
        "AXLink"
    } else if control_type_id == UIA_TabItemControlTypeId.0 {
        "AXTab"
    } else if control_type_id == UIA_TabControlTypeId.0 {
        "AXTabGroup"
    } else if control_type_id == UIA_MenuItemControlTypeId.0 {
        "AXMenuItem"
    } else if control_type_id == UIA_MenuBarControlTypeId.0 {
        "AXMenuBar"
    } else if control_type_id == UIA_MenuControlTypeId.0 {
        "AXMenu"
    } else if control_type_id == UIA_ListItemControlTypeId.0 {
        "AXListItem"
    } else if control_type_id == UIA_ListControlTypeId.0 {
        "AXList"
    } else if control_type_id == UIA_TreeItemControlTypeId.0 {
        "AXOutlineRow"
    } else if control_type_id == UIA_TreeControlTypeId.0 {
        "AXOutline"
    } else if control_type_id == UIA_TextControlTypeId.0 {
        "AXStaticText"
    } else if control_type_id == UIA_ImageControlTypeId.0 {
        "AXImage"
    } else if control_type_id == UIA_SliderControlTypeId.0 {
        "AXSlider"
    } else if control_type_id == UIA_ToolBarControlTypeId.0 {
        "AXToolbar"
    } else if control_type_id == UIA_WindowControlTypeId.0 {
        "AXWindow"
    } else {
        "AXGroup"
    }
}

fn walk_element(
    walker: &IUIAutomationTreeWalker,
    elem: &IUIAutomationElement,
    depth: usize,
    max_depth: usize,
    max_nodes: usize,
    counter: &mut usize,
    truncated: &mut bool,
) -> Option<UiaNode> {
    if *counter >= max_nodes {
        *truncated = true;
        return None;
    }
    *counter += 1;

    let ctrl_type = unsafe { elem.CurrentControlType().map(|t| t.0).unwrap_or(0) };
    let role = map_control_type_to_ax_role(ctrl_type).to_string();
    let title = unsafe {
        elem.CurrentName()
            .ok()
            .map(|b| b.to_string())
            .filter(|s| !s.trim().is_empty())
    };
    let automation_id = unsafe {
        elem.CurrentAutomationId()
            .ok()
            .map(|b| b.to_string())
            .filter(|s| !s.trim().is_empty())
    };
    let enabled = unsafe { elem.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
    let bounds = unsafe {
        elem.CurrentBoundingRectangle().ok().and_then(|r| {
            let w = r.right - r.left;
            let h = r.bottom - r.top;
            if w > 0 && h > 0 {
                Some(Bounds { x: r.left, y: r.top, width: w, height: h })
            } else {
                None
            }
        })
    };

    let mut children = Vec::new();
    if depth < max_depth && *counter < max_nodes {
        if let Ok(mut child) = unsafe { walker.GetFirstChildElement(elem) } {
            loop {
                if *counter >= max_nodes {
                    *truncated = true;
                    break;
                }
                if let Some(node) =
                    walk_element(walker, &child, depth + 1, max_depth, max_nodes, counter, truncated)
                {
                    children.push(node);
                }
                match unsafe { walker.GetNextSiblingElement(&child) } {
                    Ok(next) => child = next,
                    Err(_) => break,
                }
            }
        }
    }

    Some(UiaNode {
        role,
        title,
        automation_id,
        bounds,
        enabled,
        children,
    })
}

pub fn capture_uia_tree(
    automation: &IUIAutomation,
    target_pid: Option<u32>,
    max_depth: usize,
    max_nodes: usize,
) -> Result<UiaSnapshot, String> {
    let t0 = Instant::now();
    let max_depth = max_depth.clamp(1, 15);
    let max_nodes = max_nodes.clamp(1, 1000);

    let (hwnd_u64, pid, app_name, window_title) = if let Some(want_pid) = target_pid {
        let win = enumerate_windows(64, None)
            .into_iter()
            .find(|w| w.pid == want_pid)
            .ok_or_else(|| format!("No visible window found for pid {want_pid}"))?;
        (win.hwnd, win.pid, win.app_name, win.title)
    } else {
        let fg = get_foreground_raw();
        if fg.hwnd == 0 {
            return Err("No active foreground window for UIA capture".into());
        }
        (fg.hwnd, fg.pid, fg.app_name, fg.window_title)
    };

    let hwnd = HWND(hwnd_u64 as usize as *mut core::ffi::c_void);
    let root_elem = unsafe {
        automation
            .ElementFromHandle(hwnd)
            .map_err(|e| format!("ElementFromHandle failed: {e}"))?
    };
    let walker = unsafe {
        automation
            .ControlViewWalker()
            .map_err(|e| format!("ControlViewWalker failed: {e}"))?
    };

    let mut counter = 0usize;
    let mut truncated = false;
    let root = walk_element(&walker, &root_elem, 0, max_depth, max_nodes, &mut counter, &mut truncated)
        .ok_or_else(|| "UIA walk produced empty root".to_string())?;

    Ok(UiaSnapshot {
        pid,
        app_name,
        window_title,
        root,
        node_count: counter,
        truncated,
        max_depth,
        elapsed_ms: t0.elapsed().as_secs_f64() * 1000.0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_uia_control_types_to_ax_roles() {
        assert_eq!(map_control_type_to_ax_role(UIA_ButtonControlTypeId.0), "AXButton");
        assert_eq!(map_control_type_to_ax_role(UIA_EditControlTypeId.0), "AXTextField");
        assert_eq!(map_control_type_to_ax_role(UIA_TabItemControlTypeId.0), "AXTab");
        assert_eq!(map_control_type_to_ax_role(UIA_HyperlinkControlTypeId.0), "AXLink");
        assert_eq!(map_control_type_to_ax_role(UIA_WindowControlTypeId.0), "AXWindow");
        assert_eq!(map_control_type_to_ax_role(99999), "AXGroup");
    }
}
