//! Frame boundaries on interrupted streams and truncated native messages.
use openpaper_capture_host::framing::{read_frame, write_frame};
use std::io::{self, Cursor, ErrorKind, Read};

struct FirstRead {
    error: Option<ErrorKind>,
    data: Cursor<Vec<u8>>,
}

impl Read for FirstRead {
    fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
        if let Some(kind) = self.error.take() {
            return Err(io::Error::from(kind));
        }
        self.data.read(out)
    }
}

#[test]
fn stream_boundaries_and_io_errors_remain_distinguishable() -> io::Result<()> {
    let mut wire = Vec::new();
    write_frame(&mut wire, b"one")?;
    write_frame(&mut wire, b"two")?;
    let mut input = FirstRead {
        error: Some(ErrorKind::Interrupted),
        data: Cursor::new(wire),
    };
    assert_eq!(read_frame(&mut input)?.as_deref(), Some(&b"one"[..]));
    assert_eq!(read_frame(&mut input)?.as_deref(), Some(&b"two"[..]));
    assert_eq!(read_frame(&mut input)?, None);
    input.error = Some(ErrorKind::BrokenPipe);
    assert!(matches!(read_frame(&mut input),Err(err) if err.kind() == ErrorKind::BrokenPipe));
    for size in [0, u32::MAX] {
        assert!(
            matches!(read_frame(&mut size.to_ne_bytes().as_slice()),Err(err) if err.kind() == ErrorKind::InvalidData)
        );
    }
    for len in [1, 3, 4, 5] {
        let mut wire = 2_u32.to_ne_bytes().to_vec();
        wire.extend(b"ab");
        assert!(
            matches!(read_frame(&mut &wire[..len]),Err(err) if err.kind() == ErrorKind::UnexpectedEof)
        );
    }
    assert!(
        matches!(write_frame(&mut Vec::new(), &[]),Err(err) if err.kind() == ErrorKind::InvalidData)
    );
    Ok(())
}

#[test]
fn interrupted_output_reports_the_exact_prefix_written() {
    for capacity in [2, 5] {
        let mut output = vec![0; capacity];
        let result = write_frame(&mut output.as_mut_slice(), b"abc");
        assert!(matches!(result,Err(err) if err.kind() == ErrorKind::WriteZero));
        let mut expected = 3_u32.to_ne_bytes().to_vec();
        expected.extend(b"abc");
        assert_eq!(output, expected[..capacity]);
    }
}
