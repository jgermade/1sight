//! A file with many inside, as the ones of `.zip`. Nothing is compressed: the code is small, and the images already are.

use indexmap::IndexMap;

/// How each file is checked.
fn crc32(content: &[u8]) -> u32 {
    !content.iter().fold(!0, |crc, byte| (0..8).fold(crc ^ u32::from(*byte), |crc, _| (crc >> 1) ^ (0xEDB8_8320 & (crc & 1).wrapping_neg())))
}

/// The files, by their path inside. It is for what fits in 4 GB and 65535 files, which is much more than a design.
pub fn zip_of(files: &IndexMap<String, Vec<u8>>) -> Vec<u8> {
    let short = |number: usize| u16::try_from(number).unwrap_or(u16::MAX).to_le_bytes();
    let long = |number: usize| u32::try_from(number).unwrap_or(u32::MAX).to_le_bytes();
    let (mut all, mut index) = (Vec::new(), Vec::new());
    for (name, content) in files {
        let at = all.len();
        let mut about = Vec::new();
        // The version that reads it, the names in UTF-8, without compression, and the first day that a date can be: the same design is the same file.
        for number in [20_usize, 0x0800, 0, 0, 0x21] {
            about.extend(short(number));
        }
        about.extend(crc32(content).to_le_bytes());
        about.extend([long(content.len()), long(content.len())].concat());
        about.extend([short(name.len()), short(0)].concat());
        all.extend([b"PK\x03\x04".as_slice(), &about, name.as_bytes(), content].concat());
        // Again at the end, with where it is.
        index.extend([b"PK\x01\x02".as_slice(), &short(20), &about, &[0; 10], &long(at), name.as_bytes()].concat());
    }
    let (at, count) = (all.len(), short(files.len()));
    let end = [b"PK\x05\x06".as_slice(), &[0; 4], &count, &count, &long(index.len()), &long(at), &[0; 2]].concat();
    all.extend(index);
    all.extend(end);
    all
}

#[cfg(test)]
mod tests {
    use super::crc32;

    #[test]
    fn checks_as_the_others_do() {
        assert_eq!((crc32(b"123456789"), crc32(b"")), (0xCBF4_3926, 0));
    }
}
