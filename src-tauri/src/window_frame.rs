use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Manager, Runtime, Window};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DEFAULT, DWMWCP_DONOTROUND,
    DWMWCP_ROUND, DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, SetWindowRgn, HRGN};

/// Logical radius of the large rounded corners toggled by the hidden Ctrl+E shortcut.
const ROUNDED_CORNER_RADIUS: f64 = 28.0;

/// Whether the window is clipped to large rounded corners instead of the system ones.
#[derive(Default)]
pub struct RoundedCorners(AtomicBool);

#[tauri::command]
pub fn set_rounded_window_corners<R: Runtime>(
    window: Window<R>,
    rounded_corners: tauri::State<'_, RoundedCorners>,
    enabled: bool,
) -> Result<(), String> {
    rounded_corners.0.store(enabled, Ordering::Relaxed);
    sync(&window)
}

pub fn sync<R: Runtime>(window: &Window<R>) -> Result<(), String> {
    let native_handle = window.hwnd().map_err(|error| error.to_string())?;
    let hwnd = HWND(native_handle.0);
    let is_fullscreen = window.is_fullscreen().map_err(|error| error.to_string())?;
    let is_maximized = window.is_maximized().map_err(|error| error.to_string())?;
    let is_windowed = !is_fullscreen && !is_maximized;
    let wants_large_corners = window
        .try_state::<RoundedCorners>()
        .is_some_and(|state| state.0.load(Ordering::Relaxed));

    // Native shadows add non-client insets to undecorated Windows windows.
    window
        .set_shadow(false)
        .map_err(|error| format!("failed to disable the window shadow: {error}"))?;

    let preference = match (wants_large_corners, is_windowed) {
        (true, _) => DWMWCP_DONOTROUND,
        (false, true) => DWMWCP_ROUND,
        (false, false) => DWMWCP_DEFAULT,
    };
    set_corner_preference(hwnd, preference)?;

    // The large corners also apply in fullscreen and maximized windows.
    let region = if wants_large_corners {
        let size = window.outer_size().map_err(|error| error.to_string())?;
        let scale = window.scale_factor().map_err(|error| error.to_string())?;
        let diameter = (ROUNDED_CORNER_RADIUS * 2.0 * scale).round() as i32;
        // The region's right and bottom edges are exclusive.
        let region = unsafe {
            CreateRoundRectRgn(
                0,
                0,
                size.width as i32 + 1,
                size.height as i32 + 1,
                diameter,
                diameter,
            )
        };
        if region.is_invalid() {
            return Err("failed to create the rounded window region".to_string());
        }
        region
    } else {
        HRGN::default()
    };

    // The system owns the region once it is set, so it must not be deleted here.
    if unsafe { SetWindowRgn(hwnd, Some(region), true) } == 0 {
        return Err("failed to update the window region".to_string());
    }

    Ok(())
}

fn set_corner_preference(
    hwnd: HWND,
    preference: DWM_WINDOW_CORNER_PREFERENCE,
) -> Result<(), String> {
    if let Err(error) = unsafe {
        DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            std::ptr::from_ref(&preference).cast(),
            std::mem::size_of_val(&preference) as u32,
        )
    } {
        // Windows 10 does not support the Windows 11 corner preference.
        if error.code() != windows::Win32::Foundation::E_INVALIDARG {
            return Err(format!("failed to update the window corners: {error}"));
        }
    }

    Ok(())
}
