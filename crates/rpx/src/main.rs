//! rpx command-line entrypoint.

fn main() {
    if let Err(error) = rpx::cli::run() {
        eprintln!("error: {error:#}");
        std::process::exit(1);
    }
}
