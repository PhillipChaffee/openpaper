//! ZIP32 records for the five fixed ASCII publication names, with stored data.
use crate::error_text;

fn word(output: &mut Vec<u8>, value: u16) {
    output.extend(value.to_le_bytes());
}

fn dword(output: &mut Vec<u8>, value: u32) {
    output.extend(value.to_le_bytes());
}

pub(super) fn publication(entries: [(&str, &str); 5]) -> Result<Vec<u8>, String> {
    let mut output = Vec::new();
    let mut directory = Vec::new();
    for (name, content) in entries {
        let name_length = u16::try_from(name.len()).map_err(error_text)?;
        let size = u32::try_from(content.len()).map_err(error_text)?;
        let offset = u32::try_from(output.len()).map_err(error_text)?;
        let crc = crc32fast::hash(content.as_bytes());
        dword(&mut output, 0x0403_4b50);
        word(&mut output, 10); // Minimum ZIP version for stored entries.
        output.extend([0, 0, 0, 0, 0, 0, 0x21, 0]); // Flags, method, DOS time, date (1980-01-01).
        dword(&mut output, crc);
        dword(&mut output, size);
        dword(&mut output, size);
        word(&mut output, name_length);
        word(&mut output, 0); // Extra field length.
        output.extend(name.as_bytes());
        output.extend(content.as_bytes());

        dword(&mut directory, 0x0201_4b50);
        word(&mut directory, 10); // Creator version, MS-DOS.
        directory.extend_from_slice(&output[offset as usize + 4..offset as usize + 30]);
        directory.extend([0; 10]); // Comment length, disk, internal and external attributes.
        dword(&mut directory, offset);
        directory.extend(name.as_bytes());
    }
    let offset = u32::try_from(output.len()).map_err(error_text)?;
    let size = u32::try_from(directory.len()).map_err(error_text)?;
    output.extend(directory);
    dword(&mut output, 0x0605_4b50);
    output.extend([0, 0, 0, 0, 5, 0, 5, 0]); // Disk numbers, entry counts.
    dword(&mut output, size);
    dword(&mut output, offset);
    word(&mut output, 0);
    Ok(output)
}
