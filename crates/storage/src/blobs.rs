//! Immutable object publication on the data directory's filesystem.
use crate::{BlobDirectory, Store, StoreError};
use openpaper_core::{
    ids::{BlobId, LibraryId},
    wire::AttachmentDescriptor,
};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{self, Read, Seek, Write},
    path::{Path, PathBuf},
};
use tempfile::NamedTempFile;

impl BlobDirectory {
    pub(crate) fn open(root: &Path, registered: bool) -> Result<Self, StoreError> {
        #[cfg(target_os = "linux")]
        if registered {
            use std::os::{fd::AsRawFd, unix::fs::OpenOptionsExt};
            let pinned = File::options()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(root)?;
            let path = PathBuf::from(format!("/proc/self/fd/{}", pinned.as_raw_fd()));
            let directory = Self {
                path: Some(path),
                pinned: Some(pinned),
            };
            directory.verify_binding(root)?;
            return Ok(directory);
        }
        #[cfg(not(target_os = "linux"))]
        if registered {
            return Ok(Self { path: None });
        }
        Ok(Self {
            path: Some(root.to_owned()),
            #[cfg(target_os = "linux")]
            pinned: None,
        })
    }

    fn access_path(&self) -> Result<&Path, StoreError> {
        self.path.as_deref().ok_or(StoreError::Unsupported)
    }

    pub(crate) fn verify_binding(&self, root: &Path) -> Result<(), StoreError> {
        #[cfg(target_os = "linux")]
        if let Some(directory) = &self.pinned {
            use std::os::unix::fs::MetadataExt;
            let held = directory.metadata()?;
            for path in [root, self.access_path()?] {
                let named = path.metadata()?;
                if (held.dev(), held.ino()) != (named.dev(), named.ino()) {
                    return Err(StoreError::InvalidBlob);
                }
            }
        }
        #[cfg(not(target_os = "linux"))]
        let _ = root;
        Ok(())
    }
}

/// Proof that a content-addressed file was staged within one native store.
#[derive(Clone, Debug)]
pub struct VerifiedBlob {
    pub(crate) root: PathBuf,
    pub(crate) acquired_from: Option<openpaper_content::NetworkRef>,
    pub(crate) owner: LibraryId,
    pub(crate) blob: BlobId,
    pub(crate) length: u32,
}

fn transfer(
    source: &mut impl Read,
    target: &mut impl Write,
    blob: BlobId,
    length: u32,
) -> Result<(), StoreError> {
    let mut hash = Sha256::new();
    let mut total = 0_u64;
    let mut buffer = [0; 8192];
    loop {
        let count = match source.read(&mut buffer) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => result?,
        };
        if count == 0 {
            break;
        }
        total += count as u64;
        if total > u64::from(length) {
            return Err(StoreError::InvalidBlob);
        }
        hash.update(&buffer[..count]);
        target.write_all(&buffer[..count])?;
    }
    if total != u64::from(length) || format!("{:x}", hash.finalize()) != blob.to_string() {
        return Err(StoreError::InvalidBlob);
    }
    Ok(())
}

impl VerifiedBlob {
    pub(crate) fn verify(&self, store: &Store) -> Result<(), StoreError> {
        self.open(store).map(drop)
    }

    pub(crate) fn open(&self, store: &Store) -> Result<File, StoreError> {
        self.checked_file(store, false)
    }

    fn checked_file(&self, store: &Store, sync_data: bool) -> Result<File, StoreError> {
        if self.root != store.root {
            return Err(StoreError::InvalidBlob);
        }
        let path = store
            .blob_directory
            .access_path()?
            .join(self.blob.to_string());
        if !path.symlink_metadata()?.is_file() {
            return Err(StoreError::InvalidBlob);
        }
        let mut options = File::options();
        options.read(true).write(sync_data);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::custom_flags(&mut options, libc::O_NOFOLLOW);
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::custom_flags(&mut options, 0x0020_0000);
        let mut file = options.open(path)?;
        #[cfg(windows)]
        if std::os::windows::fs::MetadataExt::file_attributes(&file.metadata()?) & 0x0400 != 0 {
            return Err(StoreError::InvalidBlob);
        }
        transfer(&mut file, &mut io::sink(), self.blob, self.length)?;
        if sync_data {
            file.sync_all()?;
        }
        file.rewind()?;
        Ok(file)
    }
}

impl Store {
    /// Confirms that the registered database is inside the directory held for blob operations.
    ///
    /// # Errors
    /// Rejects an unpinned directory, a symbolic link or a different database device/inode.
    pub fn verify_registered_file(&self, expected: [u64; 2]) -> Result<(), StoreError> {
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::MetadataExt;
            if self.blob_directory.pinned.is_some() {
                let file = self
                    .blob_directory
                    .access_path()?
                    .join("openpaper.sqlite")
                    .symlink_metadata()?;
                if file.is_file() && expected == [file.dev(), file.ino()] {
                    return Ok(());
                }
            }
        }
        #[cfg(not(target_os = "linux"))]
        let _ = expected;
        Err(StoreError::InvalidBlob)
    }

    pub(crate) fn verify_manifest(
        &self,
        owner: LibraryId,
        manifest: &openpaper_core::wire::CaptureEnvelopeV1,
        staged: Option<&[VerifiedBlob]>,
    ) -> Result<std::collections::HashMap<BlobId, u32>, StoreError> {
        let mut objects = std::collections::HashMap::new();
        for asset in std::iter::once(&manifest.payload).chain(manifest.attachments.as_ref()) {
            if asset.status == openpaper_core::wire::AttachmentStatus::Missing
                || objects.insert(asset.blob, asset.length).is_some()
            {
                continue;
            }
            let original = VerifiedBlob {
                acquired_from: None,
                root: self.root.clone(),
                owner,
                blob: asset.blob,
                length: asset.length,
            };
            let proof = match staged {
                Some(files) => files
                    .iter()
                    .find(|p| p.owner == owner && p.blob == asset.blob && p.length == asset.length)
                    .ok_or(StoreError::InvalidBlob)?,
                None => &original,
            };
            proof.verify(self)?;
        }
        Ok(objects)
    }

    /// Streams bytes to a temporary file, verifies the descriptor and installs the immutable object.
    ///
    /// # Errors
    /// Reports digest, length, write and flush failures before returning a verified handle.
    pub fn stage_blob(
        &self,
        owner: LibraryId,
        descriptor: &AttachmentDescriptor,
        source: impl Read,
    ) -> Result<VerifiedBlob, StoreError> {
        self.stage(owner, descriptor, source, |_| Ok(()))
    }

    fn stage(
        &self,
        owner: LibraryId,
        descriptor: &AttachmentDescriptor,
        mut source: impl Read,
        mut checkpoint: impl FnMut(Stage) -> io::Result<()>,
    ) -> Result<VerifiedBlob, StoreError> {
        let proof = VerifiedBlob {
            acquired_from: None,
            root: self.root.clone(),
            owner,
            blob: descriptor.blob,
            length: descriptor.length,
        };
        let directory = self.blob_directory.access_path()?;
        let mut staged = NamedTempFile::new_in(directory)?;
        checkpoint(Stage::Created)?;
        transfer(&mut source, &mut staged, proof.blob, proof.length)?;
        checkpoint(Stage::Written)?;
        staged.as_file().sync_all()?;
        checkpoint(Stage::Flushed)?;
        match staged.persist_noclobber(directory.join(proof.blob.to_string())) {
            Ok(_) => {}
            Err(err) if err.error.kind() == io::ErrorKind::AlreadyExists => {
                proof.checked_file(self, true)?;
            }
            Err(err) => return Err(err.error.into()),
        }
        checkpoint(Stage::Published)?;
        sync_directory(directory)?;
        Ok(proof)
    }
}

#[cfg(unix)]
fn sync_directory(root: &Path) -> io::Result<()> {
    File::open(root)?.sync_all()
}

#[cfg(windows)]
fn sync_directory(root: &Path) -> io::Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    // FILE_FLAG_BACKUP_SEMANTICS permits opening the directory for FlushFileBuffers.
    File::options()
        .read(true)
        .write(true)
        .custom_flags(0x0200_0000)
        .open(root)?
        .sync_all()
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stage {
    Created,
    Written,
    Flushed,
    Published,
}

#[cfg(test)]
mod tests;
