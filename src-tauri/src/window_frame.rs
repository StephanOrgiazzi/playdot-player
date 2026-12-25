use std::sync::atomic::{AtomicU8, Ordering};
use tauri::{Manager, Runtime, Window};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Dwm::{
    DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_DEFAULT, DWMWCP_DONOTROUND,
    DWMWCP_ROUND, DWM_WINDOW_CORNER_PREFERENCE,
};
use windows::Win32::Graphics::Gdi::{CreateRoundRectRgn, SetWindowRgn, HRGN};

/// Largest Ctrl+E corner radius, as a percentage of the window's shorter side.
const MAX_ROUNDED_CORNER_PERCENT: u8 = 50;

/// Ctrl+E corner radius as a percentage of the window's shorter side, so it scales with the
/// screen; 0 keeps the system corners. Keep in line with `.is-rounded-window` in styles.css.
#[derive(Default)]
pub struct RoundedCorners(AtomicU8);

#[tauri::command]
pub fn set_rounded_window_corners<R: Runtime>(
    window: Window<R>,
    rounded_corners: tauri::State<'_, RoundedCorners>,
    radius_percent: u8,
) -> Result<(), String> {
    if radius_percent > MAX_ROUNDED_CORNER_PERCENT {
        return Err(format!("invalid rounded corner radius: {radius_percent}%"));
    }
    rounded_corners.0.store(radius_percent, Ordering::Relaxed);
    sync(&window)
}

pub fn sync<R: Runtime>(window: &Window<R>) -> Result<(), String> {
    let native_handle = window.hwnd().map_err(|error| error.to_string())?;
    let hwnd = HWND(native_handle.0);
    let is_fullscreen = window.is_fullscreen().map_err(|error| error.to_string())?;
    let is_maximized = window.is_maximized().map_err(|error| error.to_string())?;
    let is_windowed = !is_fullscreen && !is_maximized;
    // The large corners only apply in fullscreen.
    let radius_percent = if is_fullscreen {
        window
            .try_state::<RoundedCorners>()
            .map_or(0, |state| state.0.load(Ordering::Relaxed))
    } else {
        0
    };
    let wants_large_corners = radius_percent > 0;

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

    let region = if wants_large_corners {
        let size = window.outer_size().map_err(|error| error.to_string())?;
        let shorter_side = f64::from(size.width.min(size.height));
        let diameter = (shorter_side * f64::from(radius_percent) / 50.0).round() as i32;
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
