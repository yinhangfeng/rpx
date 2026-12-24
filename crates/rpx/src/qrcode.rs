//! Terminal QR renderer matching the baseline's `qrcode-terminal` `small`
//! output (half-block glyphs, one-module frame, no bottom border for odd
//! module counts).

use qrcode::bits::Bits;
use qrcode::canvas::{Canvas, MaskPattern};
use qrcode::{Color, EcLevel, Version, ec};

/// Render `text` as a scannable half-block terminal QR code.
pub(crate) fn render_qr_terminal(text: &str) -> String {
    let Some((width, colors)) = encode(text) else {
        return String::new();
    };
    let dark = |x: usize, y: usize| colors[y * width + x] == Color::Dark;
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

/// Byte-mode QR encoding with the baseline `qrcode-terminal` mask penalty.
///
/// The `qrcode` crate already produces the same codewords for 8-bit input; its
/// mask choice follows the newer ISO penalty rules, while `qrcode-terminal`
/// uses the classic JS `QRUtil.getLostPoint` rules. Selecting the mask with the
/// baseline penalty keeps the matrix byte-identical without reimplementing the
/// encoder.
#[allow(clippy::cast_sign_loss)]
fn encode(text: &str) -> Option<(usize, Vec<Color>)> {
    const MASKS: [MaskPattern; 8] = [
        MaskPattern::Checkerboard,
        MaskPattern::HorizontalLines,
        MaskPattern::VerticalLines,
        MaskPattern::DiagonalLines,
        MaskPattern::LargeCheckerboard,
        MaskPattern::Fields,
        MaskPattern::Diamonds,
        MaskPattern::Meadow,
    ];

    for number in 1..=40 {
        let version = Version::Normal(number);
        let mut bits = Bits::new(version);
        if bits.push_byte_data(text.as_bytes()).is_err() {
            continue;
        }
        if bits.push_terminator(EcLevel::L).is_err() {
            continue;
        }
        let (data, ecc) = ec::construct_codewords(&bits.into_bytes(), version, EcLevel::L).ok()?;
        let width = version.width() as usize;
        let mut best: Option<(f64, MaskPattern)> = None;
        for mask in MASKS {
            let mut canvas = Canvas::new(version, EcLevel::L);
            canvas.draw_all_functional_patterns();
            canvas.draw_data(&data, &ecc);
            canvas.apply_mask(mask);
            // `getBestMaskPattern` scores `makeImpl(true, mask)`, where every
            // format-info module is light; score that matrix, then emit the
            // real format info for the winning mask.
            let mut scored = canvas.clone();
            clear_type_info(&mut scored, width);
            if number >= 7 {
                clear_version_info(&mut scored, width);
            }
            let point = lost_point(&scored, width);
            if best.as_ref().is_none_or(|(current, _)| point < *current) {
                best = Some((point, mask));
            }
        }
        let (_, mask) = best?;
        let mut canvas = Canvas::new(version, EcLevel::L);
        canvas.draw_all_functional_patterns();
        canvas.draw_data(&data, &ecc);
        canvas.apply_mask(mask);
        return Some((width, canvas.into_colors()));
    }
    None
}

/// Blank the format-info modules, matching `setupTypeInfo(true, mask)`.
#[allow(clippy::cast_possible_truncation, clippy::cast_possible_wrap)]
fn clear_type_info(canvas: &mut Canvas, width: usize) {
    for v in 0..15 {
        let y = match v {
            0..=5 => v,
            6..=7 => v + 1,
            _ => width - 15 + v,
        };
        canvas.put(8, y as i16, Color::Light);
    }
    for h in 0..15 {
        let x = match h {
            0..=7 => width - h - 1,
            8 => 7,
            _ => 15 - h - 1,
        };
        canvas.put(x as i16, 8, Color::Light);
    }
    canvas.put(8, width as i16 - 8, Color::Light);
}

/// Blank the version-info modules, matching `setupTypeNumber(true)`.
#[allow(clippy::cast_possible_truncation, clippy::cast_possible_wrap)]
fn clear_version_info(canvas: &mut Canvas, width: usize) {
    for y in 0..6 {
        for x in width - 11..=width - 9 {
            canvas.put(x as i16, y as i16, Color::Light);
        }
    }
    for y in width - 11..=width - 9 {
        for x in 0..6 {
            canvas.put(x as i16, y as i16, Color::Light);
        }
    }
}

/// Port of `qrcode-terminal`'s `QRUtil.getLostPoint`.
#[allow(
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_sign_loss,
    clippy::cast_precision_loss
)]
fn lost_point(canvas: &Canvas, width: usize) -> f64 {
    let dark = |x: usize, y: usize| canvas.get(x as i16, y as i16).is_dark();
    let mut point = 0.0;

    // LEVEL1: each module with more than five same-colored neighbours.
    for row in 0..width {
        for col in 0..width {
            let mut same = 0;
            let color = dark(col, row);
            for dy in -1_i16..=1 {
                for dx in -1_i16..=1 {
                    if dx == 0 && dy == 0 {
                        continue;
                    }
                    let x = col as i16 + dx;
                    let y = row as i16 + dy;
                    if x < 0 || y < 0 || x >= width as i16 || y >= width as i16 {
                        continue;
                    }
                    if dark(x as usize, y as usize) == color {
                        same += 1;
                    }
                }
            }
            if same > 5 {
                point += f64::from(3 + same - 5);
            }
        }
    }

    // LEVEL2: 2x2 blocks of one color.
    for row in 0..width - 1 {
        for col in 0..width - 1 {
            let count = usize::from(dark(col, row))
                + usize::from(dark(col + 1, row))
                + usize::from(dark(col, row + 1))
                + usize::from(dark(col + 1, row + 1));
            if count == 0 || count == 4 {
                point += 3.0;
            }
        }
    }

    // LEVEL3: dark-light-dark-dark-dark-light-dark runs.
    for row in 0..width {
        for col in 0..width - 6 {
            if dark(col, row)
                && !dark(col + 1, row)
                && dark(col + 2, row)
                && dark(col + 3, row)
                && dark(col + 4, row)
                && !dark(col + 5, row)
                && dark(col + 6, row)
            {
                point += 40.0;
            }
        }
    }
    for col in 0..width {
        for row in 0..width - 6 {
            if dark(col, row)
                && !dark(col, row + 1)
                && dark(col, row + 2)
                && dark(col, row + 3)
                && dark(col, row + 4)
                && !dark(col, row + 5)
                && dark(col, row + 6)
            {
                point += 40.0;
            }
        }
    }

    // LEVEL4: deviation from a 50% dark ratio.
    let dark_count = (0..width)
        .flat_map(|row| (0..width).map(move |col| (col, row)))
        .filter(|&(col, row)| dark(col, row))
        .count();
    let ratio = (100.0 * dark_count as f64 / (width * width) as f64 - 50.0).abs() / 5.0;
    point + ratio * 10.0
}

#[cfg(test)]
mod tests {
    use super::render_qr_terminal;

    #[test]
    fn matches_qrcode_terminal_small_output() {
        // Captured from `qrcode-terminal@0.12.0` with `{ small: true }`.
        let expected = concat!(
            "▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄▄\n",
            "█ ▄▄▄▄▄ █▄▀▀▄▄█▄█ █ ▄▄▄▄▄ █\n",
            "█ █   █ ███▄█  ▀▄▄█ █   █ █\n",
            "█ █▄▄▄█ ██▄▀▄▀▀██▀█ █▄▄▄█ █\n",
            "█▄▄▄▄▄▄▄█ █ ▀▄▀ ▀ █▄▄▄▄▄▄▄█\n",
            "█ ▄█  █▄▀█ ▄▄▀██▀ ▀▄█▀▀▀▀▄█\n",
            "██▄ █▄▀▄▀▀▀  ▀█▄▄▀▄▀▄▄ ▀▀ █\n",
            "█▀ ▀▀▀█▄█ ▄█▄▄█▄▀█ ▄▀▀██▀▄█\n",
            "█ ▄ ▄▀▀▄▀ ▄▀ ▄█▀ ▄█▄▀▄  ▄ █\n",
            "█▄█▄███▄▄ ▀█▀ ▄   ▄▄▄ █  ██\n",
            "█ ▄▄▄▄▄ ██▀▀ █▀██ █▄█ ██▀ █\n",
            "█ █   █ █ ▄ ▀▀██  ▄ ▄▄██▀▀█\n",
            "█ █▄▄▄█ █▀ ▀▄█▄▀ █▄█▀ ▄   █\n",
            "█▄▄▄▄▄▄▄█▄█▄▄██▄▄▄▄███▄██▄█\n",
        );
        assert_eq!(render_qr_terminal("https://192.168.1.20:7777"), expected);
    }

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
