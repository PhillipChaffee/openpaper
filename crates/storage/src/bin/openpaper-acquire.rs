//! Publishes one accepted capture from a native store.
use openpaper_storage::Store;
use std::{
    error::Error,
    io::{self, Write},
    path::Path,
};

fn main() -> Result<(), Box<dyn Error>> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    let [directory, owner, capture] = args.as_slice() else {
        return Err("usage: openpaper-acquire DIRECTORY LIBRARY_ID CAPTURE_ID".into());
    };
    let owner = owner.to_str().ok_or("invalid library ID")?.parse()?;
    let capture = capture.to_str().ok_or("invalid capture ID")?.parse()?;
    let store = Store::open(Path::new(directory))?;
    let reader = store.acquire_local(
        owner,
        capture,
        openpaper_content::AcquisitionBudget::default(),
    )?;
    writeln!(io::stdout().lock(), "{}", reader.identity())?;
    Ok(())
}
