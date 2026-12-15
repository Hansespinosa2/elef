pub(crate) fn decode_path_component(component: &str) -> Option<String> {
    let decoded = decode_percent_bytes(component)?;
    if decoded
        .iter()
        .any(|byte| *byte == b'/' || *byte == b'\\' || byte.is_ascii_control())
    {
        return None;
    }
    String::from_utf8(decoded).ok()
}

pub(crate) fn decode_header_filename(raw: &str) -> String {
    decode_percent_bytes(raw)
        .filter(|decoded| !decoded.iter().any(u8::is_ascii_control))
        .and_then(|decoded| String::from_utf8(decoded).ok())
        .unwrap_or_else(|| raw.to_owned())
}

fn decode_percent_bytes(component: &str) -> Option<Vec<u8>> {
    let input = component.as_bytes();
    let mut decoded = Vec::with_capacity(input.len());
    let mut index = 0;
    while index < input.len() {
        if input[index] == b'%' {
            let high = *input.get(index + 1)?;
            let low = *input.get(index + 2)?;
            decoded.push((hex_nibble(high)? << 4) | hex_nibble(low)?);
            index += 3;
        } else {
            decoded.push(input[index]);
            index += 1;
        }
    }
    Some(decoded)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::{decode_header_filename, decode_path_component};

    #[test]
    fn percent_decoding_keeps_components_and_rejects_separators_and_controls() {
        assert_eq!(
            decode_path_component("diagram%20one.png"),
            Some("diagram one.png".into())
        );
        assert_eq!(
            decode_path_component("notes-%C3%A9.elef"),
            Some("notes-é.elef".into())
        );
        for invalid in ["%2Fetc", "%5Cetc", "%00", "%", "%GG", "%C3%28"] {
            assert_eq!(decode_path_component(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn header_filename_decoding_preserves_legacy_fallback_and_utf8() {
        assert_eq!(decode_header_filename("caf%C3%A9.png"), "café.png");
        assert_eq!(decode_header_filename("a%5Cb.png"), "a\\b.png");
        assert_eq!(decode_header_filename("photo.png"), "photo.png");
        assert_eq!(decode_header_filename("100% legit.png"), "100% legit.png");
        assert_eq!(decode_header_filename("bad%00name.png"), "bad%00name.png");
    }
}
