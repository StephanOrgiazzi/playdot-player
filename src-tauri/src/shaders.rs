use std::path::Path;
use tauri::{AppHandle, Manager};

const AMBIENT_BORDER_SHADER: &str = "ambient-border.glsl";
const UPSCALE_SHADERS: [&str; 2] = ["FSR.glsl", "adaptive-luma-ultra.glsl"];
// NSIS and dev builds keep "../shaders" as "_up_/shaders"; the MSIX stages it as "shaders".
const SHADER_DIRECTORIES: [&str; 2] = ["_up_/shaders", "shaders"];

// mpv accepts any path and only reports a missing shader in its log, so the commands below check
// that the files are really there. Ambient borders would otherwise show a stretched video, and
// Upscale would report ON without changing the picture.
#[tauri::command]
pub fn resolve_ambient_border_shader(app: AppHandle) -> Option<String> {
    let resource_dir = app.path().resource_dir().ok()?;
    find_shader(&resource_dir, AMBIENT_BORDER_SHADER)
}

#[tauri::command]
pub fn resolve_upscale_shaders(app: AppHandle) -> Option<Vec<String>> {
    let resource_dir = app.path().resource_dir().ok()?;
    find_upscale_shaders(&resource_dir)
}

fn find_upscale_shaders(resource_dir: &Path) -> Option<Vec<String>> {
    UPSCALE_SHADERS
        .iter()
        .map(|filename| find_shader(resource_dir, filename))
        .collect()
}

fn find_shader(resource_dir: &Path, filename: &str) -> Option<String> {
    SHADER_DIRECTORIES
        .iter()
        .map(|directory| resource_dir.join(directory).join(filename))
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    struct InstallDirectory(PathBuf);

    impl InstallDirectory {
        fn with_shaders(test_name: &str, directory: &str, filenames: &[&str]) -> Self {
            let root = std::env::temp_dir().join(format!(
                "playdot-shaders-{test_name}-{}",
                std::process::id()
            ));
            let shader_directory = root.join(directory);
            fs::create_dir_all(&shader_directory).expect("shader directory should be created");
            for filename in filenames {
                fs::write(shader_directory.join(filename), "//!HOOK MAIN")
                    .expect("shader should be written");
            }
            Self(root)
        }

        fn expected_paths(&self, directory: &str) -> Vec<String> {
            UPSCALE_SHADERS
                .iter()
                .map(|filename| {
                    self.0
                        .join(directory)
                        .join(filename)
                        .to_string_lossy()
                        .into_owned()
                })
                .collect()
        }
    }

    impl Drop for InstallDirectory {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn upscale_shaders_are_found_in_the_nsis_layout() {
        let install = InstallDirectory::with_shaders("nsis", "_up_/shaders", &UPSCALE_SHADERS);

        assert_eq!(
            find_upscale_shaders(&install.0),
            Some(install.expected_paths("_up_/shaders"))
        );
    }

    #[test]
    fn upscale_shaders_are_found_in_the_msix_layout() {
        let install = InstallDirectory::with_shaders("msix", "shaders", &UPSCALE_SHADERS);

        assert_eq!(
            find_upscale_shaders(&install.0),
            Some(install.expected_paths("shaders"))
        );
    }

    #[test]
    fn upscale_shaders_are_unavailable_when_one_is_missing() {
        let install = InstallDirectory::with_shaders("partial", "shaders", &["FSR.glsl"]);

        assert_eq!(find_upscale_shaders(&install.0), None);
    }
}
