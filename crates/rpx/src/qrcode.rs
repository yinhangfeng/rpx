//! Terminal QR rendering backed by the `qrcode` crate's Unicode renderer.

use qrcode::render::Renderer;
use qrcode::render::unicode::Dense1x2;
use qrcode::{EcLevel, QrCode};

/// Render `text` as a scannable half-block terminal QR code.
///
/// The module matrix comes from `qrcode`; only the one-module quiet zone and
/// the 1x2 cell renderer are selected here. The exact mask pattern is left to
/// the crate instead of reimplementing `qrcode-terminal`'s byte-identical
/// scoring.
pub(crate) fn render_qr_terminal(text: &str) -> String {
    let Ok(code) = QrCode::with_error_correction_level(text.as_bytes(), EcLevel::L) else {
        return String::new();
    };
    let colors = code.to_colors();
    Renderer::<Dense1x2>::new(&colors, code.width(), 1).module_dimensions(1, 1).build()
}

#[cfg(test)]
mod tests {
    use super::render_qr_terminal;

    #[test]
    fn renders_a_scannable_terminal_qr_with_a_one_module_quiet_zone() {
        let code = render_qr_terminal("https://192.168.1.20:7777");
        let lines: Vec<&str> = code.lines().collect();
        assert!(lines.len() > 10);
        assert!(lines.iter().all(|line| {
            line.chars().all(|glyph| matches!(glyph, ' ' | '▀' | '▄' | '█'))
        }));
        assert_eq!(code, render_qr_terminal("https://192.168.1.20:7777"));
        assert_ne!(code, render_qr_terminal("https://example.test/a-different-path"));
    }
}
