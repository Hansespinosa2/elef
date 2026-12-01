pub(crate) fn decode_path_component(component: &str) -> Option<String> {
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
    if decoded
        .iter()
        .any(|byte| *byte == b'/' || *byte == b'\\' || byte.is_ascii_control())
    {
        return None;
    }
    String::from_utf8(decoded).ok()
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
    use super::decode_path_component;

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
}
