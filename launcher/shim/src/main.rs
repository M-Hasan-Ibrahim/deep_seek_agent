//! `deepseek.exe` - tiny command shim for DeepSeek Agent.
//!
//! Lives in <install root>\bin and runs <install root>\launcher\deepseek.ps1 with
//! Windows PowerShell (-NoProfile, process-scoped -ExecutionPolicy Bypass so the user's
//! execution policy is not modified). Arguments are forwarded unchanged with correct
//! Windows quoting (spaces, quotes and Unicode are preserved). Ctrl+C is ignored by the
//! shim itself so that the interactive agent in the same console handles it.
use std::env;
use std::path::PathBuf;
use std::process::{exit, Command};

#[link(name = "kernel32")]
extern "system" {
    fn SetConsoleCtrlHandler(handler: *const core::ffi::c_void, add: i32) -> i32;
}

fn powershell() -> PathBuf {
    if let Some(root) = env::var_os("SystemRoot") {
        let p = PathBuf::from(root).join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        if p.exists() {
            return p;
        }
    }
    PathBuf::from("powershell.exe")
}

fn main() {
    let exe = env::current_exe().unwrap_or_else(|e| {
        eprintln!("deepseek: cannot locate shim: {e}");
        exit(1)
    });
    let root = exe
        .parent()
        .and_then(|bin| bin.parent())
        .map(|p| p.to_path_buf())
        .unwrap_or_else(|| PathBuf::from("."));
    let script = root.join("launcher").join("deepseek.ps1");
    if !script.exists() {
        eprintln!("deepseek: launcher script not found at {}", script.display());
        eprintln!("deepseek: run scripts\repair.ps1 from the DeepSeek Agent folder.");
        exit(1);
    }
    unsafe {
        SetConsoleCtrlHandler(core::ptr::null(), 1);
    }
    let status = Command::new(powershell())
        .arg("-NoLogo")
        .arg("-NoProfile")
        .arg("-ExecutionPolicy")
        .arg("Bypass")
        .arg("-File")
        .arg(&script)
        .args(env::args_os().skip(1))
        .status();
    match status {
        Ok(s) => exit(s.code().unwrap_or(1)),
        Err(e) => {
            eprintln!("deepseek: failed to start Windows PowerShell: {e}");
            exit(1)
        }
    }
}
