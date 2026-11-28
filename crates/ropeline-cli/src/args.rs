//! Command-line parsing, by hand: two subcommands and three options do not earn a parser
//! dependency. Arguments stay `OsString` so a folder whose name is not UTF-8 still works.

use std::ffi::{OsStr, OsString};
use std::path::PathBuf;

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Help,
    Version,
    Map(MapArgs),
    Tests(TestsArgs),
}

#[derive(Debug, PartialEq, Eq)]
pub struct TestsArgs {
    pub folder: PathBuf,
    pub pretty: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub struct MapArgs {
    pub folder: PathBuf,
    /// Add every node and edge to the summary.
    pub graph: bool,
    /// Keep the index here; without it the index is thrown away after the run.
    pub database: Option<PathBuf>,
    pub pretty: bool,
}

/// What was wrong with the command line, worded for the person who typed it.
#[derive(Debug, PartialEq, Eq)]
pub struct UsageError(pub String);

fn usage(message: impl Into<String>) -> UsageError {
    UsageError(message.into())
}

pub fn parse(args: &[OsString]) -> Result<Command, UsageError> {
    let Some((first, rest)) = args.split_first() else {
        return Err(usage("no command given"));
    };
    match first.to_str() {
        Some("-h" | "--help" | "help") => Ok(Command::Help),
        Some("-V" | "--version") => Ok(Command::Version),
        Some("map") => parse_map(rest),
        Some("tests") => parse_tests(rest),
        _ => Err(usage(format!(
            "unknown command '{}'",
            first.to_string_lossy()
        ))),
    }
}

fn parse_map(args: &[OsString]) -> Result<Command, UsageError> {
    let mut folder: Option<PathBuf> = None;
    let mut database: Option<PathBuf> = None;
    let mut graph = false;
    let mut pretty = false;
    let mut options_done = false;
    let mut items = args.iter();
    while let Some(arg) = items.next() {
        let text = arg.to_str();
        let is_option = !options_done && arg.as_encoded_bytes().first() == Some(&b'-');
        if !is_option || text == Some("-") {
            if folder.is_some() {
                return Err(usage(format!(
                    "map takes one folder; unexpected '{}'",
                    arg.to_string_lossy()
                )));
            }
            folder = Some(PathBuf::from(arg));
            continue;
        }
        match text {
            Some("--") => options_done = true,
            Some("-h" | "--help") => return Ok(Command::Help),
            Some("--graph") => graph = true,
            Some("--pretty") => pretty = true,
            Some("--db") => {
                let value = items.next().ok_or_else(|| usage("--db needs a file"))?;
                set_database(&mut database, value)?;
            }
            Some(other) if other.starts_with("--db=") => {
                set_database(&mut database, OsStr::new(&other["--db=".len()..]))?;
            }
            _ => {
                return Err(usage(format!("unknown option '{}'", arg.to_string_lossy())));
            }
        }
    }
    let folder = folder.ok_or_else(|| usage("map needs a folder"))?;
    Ok(Command::Map(MapArgs {
        folder,
        graph,
        database,
        pretty,
    }))
}

fn parse_tests(args: &[OsString]) -> Result<Command, UsageError> {
    let mut folder: Option<PathBuf> = None;
    let mut pretty = false;
    let mut options_done = false;
    for arg in args {
        let text = arg.to_str();
        let is_option = !options_done && arg.as_encoded_bytes().first() == Some(&b'-');
        if !is_option || text == Some("-") {
            if folder.is_some() {
                return Err(usage(format!(
                    "tests takes one folder; unexpected '{}'",
                    arg.to_string_lossy()
                )));
            }
            folder = Some(PathBuf::from(arg));
            continue;
        }
        match text {
            Some("--") => options_done = true,
            Some("-h" | "--help") => return Ok(Command::Help),
            Some("--pretty") => pretty = true,
            _ => {
                return Err(usage(format!("unknown option '{}'", arg.to_string_lossy())));
            }
        }
    }
    let folder = folder.ok_or_else(|| usage("tests needs a folder"))?;
    Ok(Command::Tests(TestsArgs { folder, pretty }))
}

fn set_database(database: &mut Option<PathBuf>, value: &OsStr) -> Result<(), UsageError> {
    if value.is_empty() {
        return Err(usage("--db needs a file"));
    }
    if database.replace(PathBuf::from(value)).is_some() {
        return Err(usage("--db given more than once"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parsed(args: &[&str]) -> Result<Command, UsageError> {
        let args: Vec<OsString> = args.iter().map(OsString::from).collect();
        parse(&args)
    }

    fn map(folder: &str) -> MapArgs {
        MapArgs {
            folder: PathBuf::from(folder),
            graph: false,
            database: None,
            pretty: false,
        }
    }

    #[test]
    fn map_takes_a_folder_and_defaults_to_the_summary_with_a_throwaway_index() {
        assert_eq!(parsed(&["map", "."]), Ok(Command::Map(map("."))));
    }

    #[test]
    fn map_options_can_come_before_or_after_the_folder() {
        let expected = MapArgs {
            graph: true,
            pretty: true,
            database: Some(PathBuf::from("index.sqlite")),
            ..map("src")
        };
        let before = parsed(&["map", "--graph", "--db", "index.sqlite", "--pretty", "src"]);
        let after = parsed(&["map", "src", "--pretty", "--db=index.sqlite", "--graph"]);
        assert_eq!(before, Ok(Command::Map(expected)));
        assert_eq!(before, after);
    }

    #[test]
    fn a_double_dash_lets_a_folder_name_start_with_a_dash() {
        assert_eq!(
            parsed(&["map", "--", "--graph"]),
            Ok(Command::Map(map("--graph")))
        );
    }

    #[test]
    fn help_and_version_are_recognised() {
        assert_eq!(parsed(&["--help"]), Ok(Command::Help));
        assert_eq!(parsed(&["-h"]), Ok(Command::Help));
        assert_eq!(parsed(&["help"]), Ok(Command::Help));
        assert_eq!(parsed(&["map", "--help"]), Ok(Command::Help));
        assert_eq!(parsed(&["--version"]), Ok(Command::Version));
        assert_eq!(parsed(&["-V"]), Ok(Command::Version));
    }

    #[test]
    fn tests_takes_a_folder_and_an_optional_pretty_flag() {
        let plain = TestsArgs {
            folder: PathBuf::from("."),
            pretty: false,
        };
        assert_eq!(parsed(&["tests", "."]), Ok(Command::Tests(plain)));
        let pretty = TestsArgs {
            folder: PathBuf::from("--src"),
            pretty: true,
        };
        assert_eq!(
            parsed(&["tests", "--pretty", "--", "--src"]),
            Ok(Command::Tests(pretty))
        );
        assert_eq!(parsed(&["tests", "--help"]), Ok(Command::Help));
    }

    #[test]
    fn malformed_command_lines_are_refused_with_a_reason() {
        let cases: [(&[&str], &str); 12] = [
            (&[], "no command given"),
            (&["index", "."], "unknown command 'index'"),
            (&["map"], "map needs a folder"),
            (&["map", "a", "b"], "map takes one folder; unexpected 'b'"),
            (&["map", ".", "--full"], "unknown option '--full'"),
            (&["map", ".", "--db"], "--db needs a file"),
            (&["map", ".", "--db="], "--db needs a file"),
            (
                &["map", ".", "--db", "a", "--db", "b"],
                "--db given more than once",
            ),
            (&["map", "-g", "."], "unknown option '-g'"),
            (&["tests"], "tests needs a folder"),
            (
                &["tests", "a", "b"],
                "tests takes one folder; unexpected 'b'",
            ),
            (&["tests", ".", "--graph"], "unknown option '--graph'"),
        ];
        for (args, message) in cases {
            assert_eq!(parsed(args), Err(UsageError(message.into())), "{args:?}");
        }
    }
}
