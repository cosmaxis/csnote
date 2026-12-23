use clap::Parser;
use lattis_cli::cli::Cli;

fn main() {
    let cli = Cli::parse();
    match lattis_cli::run(cli) {
        Ok(output) => {
            if !output.is_empty() {
                println!("{output}");
            }
        }
        Err(error) => {
            eprintln!("error: {error}");
            std::process::exit(1);
        }
    }
}
