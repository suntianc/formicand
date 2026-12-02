mod canvas;
mod cua;
mod desktop;
mod foreground_input;
mod host;
mod indicator;
mod rpc;
mod takeover;
mod target;
mod window_actions;

use std::{env, process::ExitCode};

fn main() -> ExitCode {
    let args: Vec<_> = env::args().skip(1).collect();
    if args == ["--rpc"] {
        std::sync::LazyLock::force(&indicator::CAPTURE_OVERLAYS);
        return if rpc::run() {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    match args.as_slice() {
        [arg] if arg == "--probe" => (),
        _ => return ExitCode::FAILURE,
    }
    if !desktop::interactive() {
        println!("desktop_unavailable");
        return ExitCode::SUCCESS;
    }
    println!("{}", cua::installed());
    ExitCode::SUCCESS
}
