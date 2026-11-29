mod approval;
mod automation;
mod capture;
mod desktop;
mod host;
mod preview;
mod rpc;
mod takeover;
mod target;

use std::{env, process::ExitCode};
use windows::Graphics::Capture::GraphicsCaptureSession;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    if args == ["--rpc"] {
        return if rpc::run() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    match args.as_slice() {
        [arg] if arg == "--probe" || arg == "--approval-status" => (),
        _ => return ExitCode::FAILURE,
    }
    if !desktop::interactive() {
        println!("desktop_unavailable");
        return ExitCode::SUCCESS;
    }
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        println!("unavailable");
        return ExitCode::SUCCESS;
    }
    if args[0] != "--probe" {
        let answer = approval::readiness();
        println!("{answer}");
        unsafe { RoUninitialize() };
        return ExitCode::SUCCESS;
    }
    let support = GraphicsCaptureSession::IsSupported();
    unsafe { RoUninitialize() };
    match support {
        Ok(supported) => {
            println!("{supported}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!(
                "GraphicsCaptureSession::IsSupported failed: {}",
                error.code()
            );
            println!("unavailable");
            ExitCode::SUCCESS
        }
    }
}
