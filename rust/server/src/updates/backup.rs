//! A copy of the accounts from before an update. If the new version changed them and did not start, Helm brings back the one of before, which cannot read them.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::VERSION;
use crate::accounts::now;
use crate::accounts::store::Store;
use crate::files::write;

/// Later, the copy would silently take away all that was done since.
const LASTS: i64 = 60 * 60;

#[derive(Serialize, Deserialize)]
struct Note {
    /// The version that made the copy, which is the only one that uses it.
    from: String,
    at: i64,
}

fn beside(file: &Path, more: &str) -> PathBuf {
    let mut name = file.as_os_str().to_owned();
    name.push(more);
    name.into()
}

fn remove(file: &Path) -> io::Result<()> {
    std::fs::remove_file(file).or_else(|error| if error.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(error) })
}

pub fn back_up(store: &Store, file: &Path) -> io::Result<()> {
    let (copy, unfinished) = (beside(file, ".before-update"), beside(file, ".copying"));
    remove(&unfinished)?;
    store.copy_to(&unfinished)?;
    std::fs::rename(unfinished, copy)?;
    write(&beside(file, ".update.json"), &serde_json::to_string(&Note { from: VERSION.into(), at: now() })?)?;
    Ok(())
}

/// Opens the accounts, or the copy of before an update that was undone. The ones of the update stay next to them.
pub fn open_store(file: &Path) -> io::Result<Store> {
    let error = match Store::open(file) {
        Err(error) if error.kind() == io::ErrorKind::Unsupported => error,
        opened => return opened,
    };
    let (copy, note) = (beside(file, ".before-update"), beside(file, ".update.json"));
    let saved: Option<Note> = std::fs::read(&note).ok().and_then(|text| serde_json::from_slice(&text).ok());
    if !saved.is_some_and(|saved| saved.from == VERSION && now() - saved.at < LASTS) || !copy.is_file() {
        return Err(error);
    }
    eprintln!("The update was undone, and it had changed the accounts. The ones of before it are back.");
    let undone = beside(file, ".of-update");
    // The accounts are there at every moment: without the file, the next start would make an empty one. So it is copied, and the other takes its place at once.
    for more in ["", "-wal", "-shm"] {
        let (from, to) = (beside(file, more), beside(&undone, more));
        remove(&to)?;
        if from.is_file() {
            std::fs::copy(from, to)?;
        }
    }
    // They are of the ones of the update, and SQLite would read them with the others.
    for more in ["-wal", "-shm"] {
        remove(&beside(file, more))?;
    }
    std::fs::rename(copy, file)?;
    remove(&note)?;
    Store::open(file)
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;

    /// As a later version leaves the file.
    fn change(file: &Path) {
        let mut bytes = std::fs::read(file).unwrap();
        // SQLite keeps the version there.
        bytes[60..64].copy_from_slice(&9999_u32.to_be_bytes());
        std::fs::write(file, bytes).unwrap();
    }

    #[test]
    fn an_update_that_is_undone_gives_the_accounts_back_once() {
        let directory = std::env::temp_dir().join(format!("onesight-backup-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let file = directory.join("accounts.db");
        let store = open_store(&file).unwrap();
        store.set_setting("a", "before").unwrap();
        back_up(&store, &file).unwrap();
        store.set_setting("a", "after").unwrap();
        drop(store);
        // Nothing is lost if the update did not change them.
        assert_eq!(open_store(&file).unwrap().setting("a").unwrap().as_deref(), Some("after"));
        change(&file);
        let store = open_store(&file).unwrap();
        assert_eq!(store.setting("a").unwrap().as_deref(), Some("before"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(&file).unwrap().permissions().mode() & 0o777, 0o600);
        }
        drop(store);
        assert!(beside(&file, ".of-update").is_file());
        change(&file);
        assert!(open_store(&file).is_err());

        // A copy that is old, or of another version, is not used.
        for (from, at) in [(VERSION, now() - LASTS), ("0.0.1", now())] {
            std::fs::copy(beside(&file, ".of-update"), beside(&file, ".before-update")).unwrap();
            std::fs::write(beside(&file, ".update.json"), serde_json::to_vec(&Note { from: from.into(), at }).unwrap()).unwrap();
            assert!(open_store(&file).is_err(), "{from}");
        }
        std::fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn accounts_that_could_not_be_given_back_stay() {
        let directory = std::env::temp_dir().join(format!("onesight-backup-stops-{}", std::process::id()));
        let file = directory.join("accounts.db");
        // Something that cannot be taken away stops it in the middle.
        let obstacle = beside(&file, ".of-update-wal");
        std::fs::create_dir_all(&obstacle).unwrap();
        let store = open_store(&file).unwrap();
        store.set_setting("a", "before").unwrap();
        back_up(&store, &file).unwrap();
        drop(store);
        change(&file);
        for _ in 0..2 {
            assert!(open_store(&file).is_err());
            assert!(file.is_file());
        }
        std::fs::remove_dir(obstacle).unwrap();
        assert_eq!(open_store(&file).unwrap().setting("a").unwrap().as_deref(), Some("before"));
        std::fs::remove_dir_all(directory).unwrap();
    }
}
