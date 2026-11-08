use std::path::Path;
use tauri::{AppHandle, Manager};

const AMBIENT_BORDER_SHADER: &str = "ambient-border.glsl";
// NSIS and dev builds keep "../shaders" as "_up_/shaders"; the MSIX stages it as "shaders".
const SHADER_DIRECTORIES: [&str; 2] = ["_up_/shaders", "shaders"];

// mpv only reports a missing shader in its log, and ambient borders would then show a stretched
// video, so this checks that the file is really there.
#[tauri::command]
pub fn resolve_ambient_border_shader(app: AppHandle) -> Option<String> {
    let resource_dir = app.path().resource_dir().ok()?;
    find_shader(&resource_dir, AMBIENT_BORDER_SHADER)
}

fn find_shader(resource_dir: &Path, filename: &str) -> Option<String> {
    SHADER_DIRECTORIES
        .iter()
        .map(|directory| resource_dir.join(directory).join(filename))
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}
