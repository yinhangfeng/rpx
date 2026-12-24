//! Terminal QR renderer matching the baseline's `qrcode-terminal` `small`
//! output (half-block glyphs, one-module frame, no bottom border for odd
//! module counts).

use qrcode::{EcLevel, QrCode, Version};

/// Render `text` as a scannable half-block terminal QR code.
pub(crate) fn render_qr_terminal(text: &str) -> String {
    let Some(code) = (1..=40).find_map(|version| {
        QrCode::with_version(text.as_bytes(), Version::Normal(version), EcLevel::L).ok()
    }) else {
        return String::new();
    };
    let width = code.width();
    let dark = |x: usize, y: usize| code[(x, y)] == qrcode::Color::Dark;
    let odd = width % 2 == 1;

    let mut out = String::new();
    out.push_str(&"▄".repeat(width + 2));
    out.push('\n');
    for row in (0..width).step_by(2) {
        out.push('█');
        for col in 0..width {
            let top = dark(col, row);
            let bottom = if row + 1 < width { dark(col, row + 1) } else { false };
            out.push(match (top, bottom) {
                (false, false) => '█',
                (false, true) => '▀',
                (true, false) => '▄',
                (true, true) => ' ',
            });
        }
        out.push('█');
        out.push('\n');
    }
    if !odd {
        out.push_str(&"▀".repeat(width + 2));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::render_qr_terminal;

    #[test]
    fn renders_half_blocks_with_a_frame_and_is_deterministic() {
        let code = render_qr_terminal("https://192.168.1.20:7777");
        let lines: Vec<&str> = code.lines().collect();
        assert!(lines.len() > 10);
        assert!(lines[0].chars().all(|glyph| glyph == '▄'));
        assert!(lines[1..].iter().all(|line| {
            line.starts_with('█')
                && line.ends_with('█')
                && line.chars().all(|glyph| matches!(glyph, '▀' | '▄' | '█' | ' '))
        }));
        assert_eq!(code, render_qr_terminal("https://192.168.1.20:7777"));
        assert_ne!(code, render_qr_terminal("https://example.test/a-different-path"));
    }
}
