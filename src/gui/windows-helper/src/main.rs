use std::{env, process::ExitCode};
use windows::Graphics::Capture::GraphicsCaptureSession;
use windows::Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED};

fn main() -> ExitCode {
    if env::args_os().skip(1).collect::<Vec<_>>() != ["--probe"] {
        return ExitCode::FAILURE;
    }
    if unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.is_err() {
        return ExitCode::FAILURE;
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
