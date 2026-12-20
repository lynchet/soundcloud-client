use std::path::Path;
use std::{env, fs};

/// Where `bundle > resources` in tauri.conf.json takes DirectML.dll from; the installer puts
/// it next to the exe.
const STAGED_DIRECTML: &str = "gen/redist/DirectML.dll";

/// The C++ runtime ONNX Runtime's prebuilt library links against. The installer is per-user and
/// can't run Microsoft's (elevated) redistributable, so these ship next to the exe instead, which
/// Microsoft supports as app-local deployment.
const VC_RUNTIME: [&str; 4] = ["msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll"];

fn main() {
    stage_directml();
    stage_vc_runtime();
    // app commands are listed so the capability files decide which window may call which
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["native_invoke", "native_send", "sep_start", "bridge_reply", "bridge_event"]),
    ))
    .expect("failed to run tauri-build");
}

/// The vocal remover links ONNX Runtime in, and ONNX Runtime loads DirectML.dll from next to
/// the exe (the copy in System32 is too old on most Windows versions), so the installer has to
/// ship it. ort-sys's build script copies the DLL into the target folder, and runs before this
/// one: ort-sys is a direct dependency and has a `links` key. From there it is staged where the
/// bundler looks.
fn stage_directml() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let out_dir = env::var_os("OUT_DIR").expect("OUT_DIR is set for build scripts");
    // OUT_DIR is <target>/<profile>/build/<package>-<hash>/out
    let profile_dir = Path::new(&out_dir)
        .ancestors()
        .find(|dir| dir.file_name().is_some_and(|name| name == "build"))
        .and_then(Path::parent)
        .expect("the target folder, from OUT_DIR");
    let dll = profile_dir.join("DirectML.dll");
    println!("cargo:rerun-if-changed={}", dll.display());

    // a copy keeps the source's modified time, so size and time tell whether it is current
    let stamp = |path: &Path| fs::metadata(path).ok().map(|m| (m.len(), m.modified().ok()));
    let Some(source) = stamp(&dll) else {
        panic!("{} is missing; ort-sys (feature copy-dylibs) should have put it there", dll.display());
    };
    let staged = Path::new(STAGED_DIRECTML);
    if stamp(staged) == Some(source) {
        return;
    }
    // copy, then rename, so a build running alongside never ships half a file
    let partial = staged.with_extension(format!("dll.{}.part", std::process::id()));
    fs::create_dir_all(staged.parent().expect("a folder")).expect("could not create gen/redist");
    fs::copy(&dll, &partial).unwrap_or_else(|e| panic!("could not copy {}: {e}", dll.display()));
    if fs::rename(&partial, staged).is_err() {
        let _ = fs::remove_file(&partial);
        assert_eq!(stamp(staged), Some(source), "could not stage {}", dll.display());
    }
}

/// Copies the VC++ runtime DLLs from the Visual Studio install that builds this into gen/redist.
fn stage_vc_runtime() {
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    println!("cargo:rerun-if-env-changed=VCToolsRedistDir");
    let crt = vc_runtime_dir().unwrap_or_else(|| {
        panic!("the VC++ runtime (VC/Redist/MSVC/<version>/x64/Microsoft.VC14x.CRT) was not found; install the MSVC build tools")
    });
    let staged = Path::new(STAGED_DIRECTML).parent().expect("a folder");
    fs::create_dir_all(staged).expect("could not create gen/redist");
    for name in VC_RUNTIME {
        let from = crt.join(name);
        let to = staged.join(name);
        let len = |path: &Path| fs::metadata(path).ok().map(|m| m.len());
        if len(&from).is_none() {
            panic!("{} is missing", from.display());
        }
        if len(&from) == len(&to) && fs::read(&from).ok() == fs::read(&to).ok() {
            continue;
        }
        fs::copy(&from, &to).unwrap_or_else(|e| panic!("could not copy {}: {e}", from.display()));
    }
}

/// `x64\Microsoft.VC14x.CRT` under the newest `VC\Redist\MSVC\<version>` of the newest Visual Studio.
fn vc_runtime_dir() -> Option<std::path::PathBuf> {
    let pick = |redist: &Path| -> Option<std::path::PathBuf> {
        // a version folder holds x64\Microsoft.VC14x.CRT; pick the newest that has one
        let mut found: Vec<std::path::PathBuf> = fs::read_dir(redist)
            .ok()?
            .flatten()
            .map(|e| e.path().join("x64"))
            .filter_map(|x64| {
                fs::read_dir(&x64).ok()?.flatten().map(|e| e.path()).find(|p| {
                    p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("Microsoft.VC14") && n.ends_with(".CRT"))
                })
            })
            .collect();
        found.sort();
        found.pop()
    };
    // a developer prompt names it directly
    if let Some(dir) = env::var_os("VCToolsRedistDir") {
        let dir = Path::new(&dir);
        if let Some(crt) = pick(dir.parent().unwrap_or(dir)) {
            return Some(crt);
        }
    }
    // otherwise ask the Visual Studio installer where Visual Studio is
    let program_files_x86 = env::var_os("ProgramFiles(x86)").unwrap_or_else(|| "C:/Program Files (x86)".into());
    let vswhere = Path::new(&program_files_x86).join("Microsoft Visual Studio").join("Installer").join("vswhere.exe");
    let output = std::process::Command::new(vswhere)
        .args(["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath"])
        .output()
        .ok()?;
    let install = String::from_utf8_lossy(&output.stdout).trim().to_owned();
    if install.is_empty() {
        return None;
    }
    pick(&Path::new(&install).join("VC").join("Redist").join("MSVC"))
}
