//! The `ropeline` command: index a local folder and print its code map, or list the tests it
//! declares, as JSON.
//!
//! It reads the folder it is given as data and never runs anything from it: no child
//! process, no network (`clippy.toml` enforces both). The only things it writes are the
//! index database, which is a throwaway folder in the temp folder unless `--db` names a
//! file, and its own output.

#![forbid(unsafe_code)]

mod args;
mod map;
mod scratch;
mod tests_list;

pub use args::{Command, MapArgs, TestsArgs, UsageError, parse};
pub use map::{FORMAT, map};
pub use scratch::Scratch;
pub use tests_list::{TESTS_FORMAT, list_tests, tests_json};

use ropeline_index::SourceError;
use std::ffi::OsString;
use std::io::Write;
use std::path::Path;

/// Exit status: the map was printed, or help or the version.
pub const EXIT_OK: u8 = 0;
/// Exit status: the folder could not be read or the result could not be written.
pub const EXIT_FAILED: u8 = 1;
/// Exit status: the command line was wrong; nothing was read.
pub const EXIT_USAGE: u8 = 2;

pub const HELP: &str = "\
Reads a folder as data and prints JSON about it. It never runs the code it reads.

Usage:
  ropeline map <folder> [--graph] [--db <file>] [--pretty]
  ropeline tests <folder> [--pretty]
  ropeline --help
  ropeline --version

Options for map:
  --graph      Add every file, symbol and link (up to 20,000 of each)
  --db <file>  Keep the index in <file>, so later runs re-read only changed files.
               Without it the index is thrown away after the run.
  --pretty     Indent the JSON

tests lists every test the folder declares in Rust, Python, Go, JavaScript or TypeScript,
with the spec ID each one names and where that ID came from (title, doc, name or suite).
Options for tests:
  --pretty     Indent the JSON
A very large folder is cut short at 200,000 tests; the output then has truncated set to true.
";

/// Runs one command line (without the program name) and returns the exit status.
/// `temp` is where a throwaway index goes; the binary passes the system temp folder.
pub fn run(args: &[OsString], temp: &Path, out: &mut dyn Write, err: &mut dyn Write) -> u8 {
    let command = match parse(args) {
        Ok(command) => command,
        Err(UsageError(message)) => {
            let _ = writeln!(err, "ropeline: {message}\n\n{HELP}");
            return EXIT_USAGE;
        }
    };
    let printed = match command {
        Command::Help => write!(out, "{HELP}"),
        Command::Version => writeln!(out, "ropeline {}", env!("CARGO_PKG_VERSION")),
        Command::Map(request) => match map_to_json(&request, temp) {
            Ok(text) => writeln!(out, "{text}"),
            Err(message) => {
                let _ = writeln!(err, "ropeline: {message}");
                return EXIT_FAILED;
            }
        },
        Command::Tests(request) => match tests_to_json(&request) {
            Ok(text) => writeln!(out, "{text}"),
            Err(message) => {
                let _ = writeln!(err, "ropeline: {message}");
                return EXIT_FAILED;
            }
        },
    };
    match printed.and_then(|()| out.flush()) {
        Ok(()) => EXIT_OK,
        Err(error) => {
            let _ = writeln!(err, "ropeline: could not write the output: {error}");
            EXIT_FAILED
        }
    }
}

fn map_to_json(request: &MapArgs, temp: &Path) -> Result<String, String> {
    // Kept alive until the map is built, then dropped, which removes the throwaway index.
    let scratch;
    let database = match &request.database {
        Some(file) => file.clone(),
        None => {
            scratch = Scratch::new_in(temp)
                .map_err(|error| format!("could not make a throwaway index: {error}"))?;
            scratch.database()
        }
    };
    let value = map(&request.folder, &database, request.graph).map_err(|error| {
        format!(
            "could not map {}: {}",
            request.folder.display(),
            error.message
        )
    })?;
    let text = if request.pretty {
        serde_json::to_string_pretty(&value)
    } else {
        serde_json::to_string(&value)
    };
    text.map_err(|error| format!("could not encode the map: {error}"))
}

/// The readers stop at a fixed depth, but the main thread's stack is only 1 MB on Windows, so the
/// work runs on a thread with room to spare.
const TESTS_STACK_BYTES: usize = 64 << 20;

fn tests_to_json(request: &TestsArgs) -> Result<String, String> {
    let folder = request.folder.clone();
    let pretty = request.pretty;
    let listed = std::thread::Builder::new()
        .name("ropeline-tests".into())
        .stack_size(TESTS_STACK_BYTES)
        .spawn(move || {
            // Compact output is written straight from the inventory; only the pretty form pays for
            // a `Value` tree.
            if pretty {
                list_tests(&folder).and_then(|value| {
                    serde_json::to_string_pretty(&value)
                        .map_err(|error| SourceError::new("ValueError", error.to_string()))
                })
            } else {
                tests_json(&folder)
            }
        })
        .map_err(|error| format!("could not start reading the tests: {error}"))?
        .join()
        .map_err(|_| "reading the tests stopped unexpectedly".to_owned())?;
    listed.map_err(|error| {
        format!(
            "could not read the tests in {}: {}",
            request.folder.display(),
            error.message
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Output that refuses every write, like a closed pipe.
    struct Closed;

    impl Write for Closed {
        fn write(&mut self, _: &[u8]) -> std::io::Result<usize> {
            Err(std::io::ErrorKind::BrokenPipe.into())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn output_that_cannot_be_written_is_a_failure_not_a_panic() {
        let mut err = Vec::new();
        let status = run(
            &["--version".into()],
            &std::env::temp_dir(),
            &mut Closed,
            &mut err,
        );
        assert_eq!(status, EXIT_FAILED);
        let message = String::from_utf8(err).expect("UTF-8");
        assert!(
            message.starts_with("ropeline: could not write the output"),
            "{message}"
        );
    }
}
