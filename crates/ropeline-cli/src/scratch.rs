//! A throwaway index: a fresh folder under the system temp folder, removed when dropped,
//! so a run without `--db` leaves nothing behind in the project or the temp folder.

use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Scratch {
    folder: PathBuf,
}

impl Scratch {
    /// Makes a new, empty folder inside `base`. `create_dir` fails on a name that already
    /// exists, so two runs never share a folder.
    pub fn new_in(base: &Path) -> io::Result<Self> {
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|elapsed| elapsed.as_nanos())
            .unwrap_or_default();
        let mut last = None;
        for attempt in 0..64 {
            let folder = base.join(format!("ropeline-{}-{stamp}-{attempt}", std::process::id()));
            match std::fs::create_dir(&folder) {
                Ok(()) => return Ok(Self { folder }),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => last = Some(error),
                Err(error) => return Err(error),
            }
        }
        Err(last.unwrap_or_else(|| io::Error::other("no free scratch folder")))
    }

    pub fn database(&self) -> PathBuf {
        self.folder.join("index.sqlite")
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        // Best effort: a folder that cannot be removed stays in the temp folder, where
        // the operating system's own clean-up finds it.
        let _ = std::fs::remove_dir_all(&self.folder);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base(name: &str) -> PathBuf {
        let base = std::env::temp_dir().join(format!("ropeline-scratch-test-{name}"));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).expect("base folder");
        base
    }

    #[test]
    fn each_scratch_gets_its_own_folder_and_removes_it_when_dropped() {
        let base = base("own");
        let first = Scratch::new_in(&base).expect("first");
        let second = Scratch::new_in(&base).expect("second");
        assert_ne!(first.database(), second.database());
        std::fs::write(first.database(), b"index").expect("write");
        drop(first);
        drop(second);
        let left: Vec<_> = std::fs::read_dir(&base).expect("list").collect();
        assert!(left.is_empty(), "left behind: {left:?}");
        std::fs::remove_dir_all(&base).expect("clean up");
    }

    #[test]
    fn a_missing_base_folder_is_an_error_not_a_panic() {
        let missing = base("missing").join("not-here");
        assert!(Scratch::new_in(&missing).is_err());
    }
}
