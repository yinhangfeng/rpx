//! `imgx`: imgix/meema-style on-the-fly image transforms for a route.
//!
//! The baseline turns query parameters (`?w=200&h=1200&q=80&format=webp`) into
//! a decode → resize/ops → encode pipeline and caches the result by source
//! bytes. This module mirrors that contract: the same parameter grammar, fit
//! math, fallbacks and response headers. The encoder is Rust's `image` crate
//! rather than `ts-images`, so re-encoded bytes are not bit-identical even when
//! the dimensions and format match; see `tests/parity/divergences.json`.
#![allow(
    clippy::assigning_clones,
    clippy::cast_possible_truncation,
    clippy::cast_possible_wrap,
    clippy::cast_precision_loss,
    clippy::cast_sign_loss,
    clippy::float_cmp,
    clippy::many_single_char_names,
    clippy::struct_excessive_bools,
    clippy::too_many_lines
)]

use std::collections::HashMap;
use std::io::Cursor;
use std::sync::{Arc, LazyLock, Mutex};

use bytes::Bytes;
use image::codecs::avif::AvifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::webp::WebPEncoder;
use image::imageops::{self, FilterType};
use image::{DynamicImage, ExtendedColorType, ImageEncoder, ImageFormat};
use sha2::{Digest, Sha256};

const TRIGGER: &[&str] = &[
    "w",
    "h",
    "width",
    "height",
    "q",
    "fm",
    "format",
    "auto",
    "blur",
    "sharp",
    "greyscale",
    "grayscale",
    "bri",
    "sat",
    "hue",
    "tint",
    "rot",
    "flip",
    "flop",
    "lossless",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fit {
    Clip,
    Max,
    Min,
    Crop,
    Scale,
    Fill,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Position {
    Center,
    Top,
    Bottom,
    Left,
    Right,
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OutputFormat {
    Jpeg,
    Png,
    WebP,
    Avif,
    Gif,
    Bmp,
}

impl OutputFormat {
    fn content_type(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
            Self::WebP => "image/webp",
            Self::Avif => "image/avif",
            Self::Gif => "image/gif",
            Self::Bmp => "image/bmp",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "jpg" | "jpeg" => Some(Self::Jpeg),
            "png" => Some(Self::Png),
            "webp" => Some(Self::WebP),
            "avif" => Some(Self::Avif),
            "gif" => Some(Self::Gif),
            "bmp" => Some(Self::Bmp),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, Default)]
struct Rgba8 {
    r: u8,
    g: u8,
    b: u8,
    a: u8,
}

#[derive(Debug, Clone)]
struct Transform {
    width: Option<f64>,
    height: Option<f64>,
    fit: Fit,
    position: Position,
    aspect_ratio: Option<f64>,
    dpr: f64,
    quality: Option<u8>,
    format: Option<OutputFormat>,
    auto_format: bool,
    lossless: Option<bool>,
    blur: Option<f32>,
    sharpen: bool,
    grayscale: bool,
    brightness: Option<f32>,
    saturation: Option<f32>,
    hue: Option<f32>,
    tint: Option<Rgba8>,
    rotate: Option<f32>,
    flip: bool,
    flop: bool,
    background: Option<Rgba8>,
}

/// Runtime options resolved from a route's `imgx` config value.
pub(crate) struct ResolvedImgx {
    quality: u8,
    max_width: u32,
    max_height: u32,
    max_input_bytes: usize,
    cache: Option<Arc<ImgxCache>>,
}

impl ResolvedImgx {
    pub(crate) fn max_input_bytes(&self) -> usize {
        self.max_input_bytes
    }
}

/// A bounded LRU of transformed variants, keyed by source bytes + transform.
struct ImgxCache {
    entries: Mutex<CacheInner>,
    max_bytes: usize,
    max_entries: usize,
}

struct CacheInner {
    map: HashMap<String, (Bytes, &'static str)>,
    order: Vec<String>,
    total: usize,
}

impl ImgxCache {
    fn new(max_bytes: usize, max_entries: usize) -> Self {
        Self {
            entries: Mutex::new(CacheInner { map: HashMap::new(), order: Vec::new(), total: 0 }),
            max_bytes,
            max_entries,
        }
    }

    fn get(&self, key: &str) -> Option<(Bytes, &'static str)> {
        let mut inner = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        let value = inner.map.get(key).cloned()?;
        inner.order.retain(|item| item != key);
        inner.order.push(key.to_owned());
        Some(value)
    }

    fn set(&self, key: String, bytes: Bytes, content_type: &'static str) {
        if bytes.len() > self.max_bytes {
            return;
        }
        let mut inner = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((old, _)) = inner.map.remove(&key) {
            inner.total = inner.total.saturating_sub(old.len());
        }
        inner.order.retain(|item| item != &key);
        inner.total += bytes.len();
        inner.map.insert(key.clone(), (bytes, content_type));
        inner.order.push(key);
        while inner.order.len() > self.max_entries || inner.total > self.max_bytes {
            let Some(oldest) = inner.order.first().cloned() else { break };
            inner.order.remove(0);
            if let Some((old, _)) = inner.map.remove(&oldest) {
                inner.total = inner.total.saturating_sub(old.len());
            }
        }
    }
}

static CACHES: LazyLock<Mutex<HashMap<String, Arc<ResolvedImgx>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Resolve a route's `imgx` config, reusing one cache per uid + config value.
pub(crate) fn resolve(uid: &str, value: Option<&serde_json::Value>) -> Option<Arc<ResolvedImgx>> {
    let value = value?;
    if value == &serde_json::Value::Bool(false) || value.is_null() {
        return None;
    }
    let key = format!("{uid}\u{0}{value}");
    if let Some(found) = CACHES.lock().unwrap_or_else(std::sync::PoisonError::into_inner).get(&key)
    {
        return Some(Arc::clone(found));
    }
    let object = value.as_object();
    let number = |name: &str| {
        object
            .and_then(|object| object.get(name))
            .and_then(serde_json::Value::as_f64)
            .filter(|value| value.is_finite())
    };
    let clamp = |value: Option<f64>, min: f64, max: f64| {
        value.map(|value| value.clamp(min, max).round() as u32)
    };
    let cache_enabled = object
        .and_then(|object| object.get("cache"))
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(true);
    let cache = cache_enabled.then(|| {
        Arc::new(ImgxCache::new(
            number("cacheMaxBytes")
                .filter(|value| *value > 0.0)
                .map_or(64 * 1024 * 1024, |value| {
                    usize::try_from(value.round() as u64).unwrap_or(usize::MAX)
                }),
            number("cacheMaxEntries")
                .filter(|value| *value > 0.0)
                .map_or(500, |value| usize::try_from(value.round() as u64).unwrap_or(usize::MAX)),
        ))
    });
    let resolved = Arc::new(ResolvedImgx {
        quality: clamp(number("quality"), 1.0, 100.0).unwrap_or(80) as u8,
        max_width: clamp(number("maxWidth"), 2.0, 16384.0).unwrap_or(8192),
        max_height: clamp(number("maxHeight"), 2.0, 16384.0).unwrap_or(8192),
        max_input_bytes: number("maxInputBytes")
            .filter(|value| *value > 0.0)
            .map_or(32 * 1024 * 1024, |value| {
                usize::try_from(value.round() as u64).unwrap_or(usize::MAX)
            }),
        cache,
    });
    CACHES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .insert(key, Arc::clone(&resolved));
    Some(resolved)
}

fn number(value: Option<&str>) -> Option<f64> {
    let value = value?;
    if value.is_empty() {
        return None;
    }
    value.trim().parse::<f64>().ok().filter(|value| value.is_finite())
}

fn bool_param(value: Option<&str>) -> bool {
    matches!(value, Some("" | "1" | "true" | "yes"))
}

fn dimension(value: Option<&str>) -> Option<f64> {
    number(value).filter(|value| *value > 0.0)
}

fn color(value: Option<&str>) -> Option<Rgba8> {
    let value = value?;
    match value.to_ascii_lowercase().as_str() {
        "white" => return Some(Rgba8 { r: 255, g: 255, b: 255, a: 255 }),
        "black" => return Some(Rgba8 { r: 0, g: 0, b: 0, a: 255 }),
        "transparent" => return Some(Rgba8 { r: 0, g: 0, b: 0, a: 0 }),
        _ => {}
    }
    let hex = value.strip_prefix('#').unwrap_or(value);
    if !hex.chars().all(|character| character.is_ascii_hexdigit()) {
        return None;
    }
    let parse = |part: &str| u8::from_str_radix(part, 16).ok();
    match hex.len() {
        3 | 4 => {
            let mut chars = hex.chars();
            let mut next = || {
                let character = chars.next()?;
                parse(&format!("{character}{character}"))
            };
            Some(Rgba8 {
                r: next()?,
                g: next()?,
                b: next()?,
                a: if hex.len() == 4 { next()? } else { 255 },
            })
        }
        6 | 8 => Some(Rgba8 {
            r: parse(&hex[0..2])?,
            g: parse(&hex[2..4])?,
            b: parse(&hex[4..6])?,
            a: if hex.len() == 8 { parse(&hex[6..8])? } else { 255 },
        }),
        _ => None,
    }
}

fn crop_position(value: Option<&str>) -> Position {
    let Some(value) = value else { return Position::Center };
    let parts: Vec<String> =
        value.split(',').map(|part| part.trim().to_ascii_lowercase()).collect();
    let has = |name: &str| parts.iter().any(|part| part == name);
    let vertical = if has("top") {
        Some("top")
    } else if has("bottom") {
        Some("bottom")
    } else {
        None
    };
    let horizontal = if has("left") {
        Some("left")
    } else if has("right") {
        Some("right")
    } else {
        None
    };
    match (vertical, horizontal) {
        (Some("top"), Some("left")) => Position::TopLeft,
        (Some("top"), Some("right")) => Position::TopRight,
        (Some("bottom"), Some("left")) => Position::BottomLeft,
        (Some("bottom"), Some("right")) => Position::BottomRight,
        (Some("top"), _) => Position::Top,
        (Some("bottom"), _) => Position::Bottom,
        (_, Some("left")) => Position::Left,
        (_, Some("right")) => Position::Right,
        _ => Position::Center,
    }
}

/// Query pairs as `URLSearchParams` reads them (`+` is a space, duplicates keep
/// the first value).
fn query_pairs(search: &str) -> Vec<(String, String)> {
    let search = search.strip_prefix('?').unwrap_or(search);
    let mut out = Vec::new();
    for part in search.split('&') {
        if part.is_empty() {
            continue;
        }
        let (name, value) = part.split_once('=').unwrap_or((part, ""));
        let decode = |value: &str| {
            let replaced = value.replace('+', " ");
            percent_decode(&replaced).unwrap_or(replaced)
        };
        out.push((decode(name), decode(value)));
    }
    out
}

fn percent_decode(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = value.get(index + 1..index + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(out).ok()
}

struct Params {
    pairs: Vec<(String, String)>,
}

impl Params {
    fn get(&self, name: &str) -> Option<&str> {
        self.pairs.iter().find(|(key, _)| key == name).map(|(_, value)| value.as_str())
    }

    fn has(&self, name: &str) -> bool {
        self.pairs.iter().any(|(key, _)| key == name)
    }
}

/// Cheap pre-check matching the baseline regex: a trigger name followed by `=`.
pub(crate) fn has_imgx_params(search: &str) -> bool {
    if search.len() <= 1 {
        return false;
    }
    search.strip_prefix('?').unwrap_or(search).split('&').any(|part| match part.split_once('=') {
        Some((name, _)) => TRIGGER.contains(&name),
        None => false,
    })
}

/// `parseImgxParams`: `None` when no transform-triggering parameter is present.
fn parse(search: &str) -> Option<Transform> {
    if !has_imgx_params(search) {
        return None;
    }
    let pairs = query_pairs(search);
    let params = Params { pairs };
    let auto: Vec<String> = params
        .get("auto")
        .unwrap_or_default()
        .split(',')
        .map(|part| part.trim().to_ascii_lowercase())
        .filter(|part| !part.is_empty())
        .collect();
    let mut auto_format = auto.iter().any(|part| part == "format");
    let mut format = None;
    match params.get("fm").or_else(|| params.get("format")).map(str::to_ascii_lowercase) {
        Some(value) if value == "auto" => auto_format = true,
        Some(value) => format = OutputFormat::parse(&value),
        None => {}
    }
    let mut fit =
        params.get("fit").or_else(|| params.get("f")).unwrap_or("clip").to_ascii_lowercase();
    if fit == "clamp" {
        fit = "clip".to_owned();
    }
    if fit == "fillmax" {
        fit = "fill".to_owned();
    }
    let fit = match fit.as_str() {
        "max" => Fit::Max,
        "min" => Fit::Min,
        "crop" => Fit::Crop,
        "scale" => Fit::Scale,
        "fill" => Fit::Fill,
        _ => Fit::Clip,
    };
    let aspect_ratio = params.get("ar").and_then(|value| {
        let (width, height) = value.split_once(':')?;
        let valid = |part: &str| {
            let (whole, fraction) = part.split_once('.').unwrap_or((part, ""));
            !whole.is_empty()
                && whole.chars().all(|character| character.is_ascii_digit())
                && fraction.chars().all(|character| character.is_ascii_digit())
        };
        if !valid(width) || !valid(height) {
            return None;
        }
        let width: f64 = width.parse().ok()?;
        let height: f64 = height.parse().ok()?;
        let ratio = width / height;
        (ratio.is_finite() && ratio > 0.0).then_some(ratio)
    });
    let quality = number(params.get("q")).map(|value| value.round().clamp(1.0, 100.0) as u8);
    let compress_quality =
        (auto.iter().any(|part| part == "compress") && quality.is_none()).then_some(75);
    let blur = number(params.get("blur"))
        .filter(|value| *value > 0.0)
        .map(|value| (value.min(2000.0) * 0.22) as f32);
    let offset = |value: Option<&str>| {
        number(value).map(|value| (1.0 + value.clamp(-100.0, 100.0) / 100.0).max(0.0) as f32)
    };
    let transform = Transform {
        width: dimension(params.get("w").or_else(|| params.get("width"))),
        height: dimension(params.get("h").or_else(|| params.get("height"))),
        fit,
        position: crop_position(params.get("crop")),
        aspect_ratio,
        dpr: number(params.get("dpr")).map_or(1.0, |value| value.clamp(0.1, 5.0)),
        quality: quality.or(compress_quality),
        format,
        auto_format,
        lossless: params.has("lossless").then(|| bool_param(params.get("lossless"))),
        blur,
        sharpen: bool_param(params.get("sharp")),
        grayscale: bool_param(params.get("greyscale")) || bool_param(params.get("grayscale")),
        brightness: offset(params.get("bri")),
        saturation: offset(params.get("sat")),
        hue: number(params.get("hue")).map(|value| value as f32),
        tint: color(params.get("tint")),
        rotate: number(params.get("rot")).map(|value| value as f32),
        flip: bool_param(params.get("flip")),
        flop: bool_param(params.get("flop")),
        background: color(params.get("bg")),
    };
    let triggers = transform.width.is_some()
        || transform.height.is_some()
        || transform.quality.is_some()
        || transform.format.is_some()
        || transform.auto_format
        || transform.lossless.is_some()
        || transform.blur.is_some()
        || transform.sharpen
        || transform.grayscale
        || transform.brightness.is_some()
        || transform.saturation.is_some()
        || transform.hue.is_some()
        || transform.tint.is_some()
        || transform.rotate.is_some()
        || transform.flip
        || transform.flop;
    triggers.then_some(transform)
}

fn dim(value: f64) -> u32 {
    u32::try_from(value.round() as i64).unwrap_or(u32::MAX).max(1)
}

fn plan_resize(
    source_width: u32,
    source_height: u32,
    transform: &Transform,
    options: &ResolvedImgx,
) -> Option<(u32, u32, Fit)> {
    let mut width = transform.width;
    let mut height = transform.height;
    if width.is_none() && height.is_none() {
        return None;
    }
    if let Some(value) = width.filter(|value| *value < 1.0) {
        width = Some(f64::from(source_width) * value);
    }
    if let Some(value) = height.filter(|value| *value < 1.0) {
        height = Some(f64::from(source_height) * value);
    }
    let aspect = f64::from(source_width) / f64::from(source_height);
    match (width, height) {
        (None, Some(value)) => width = Some(value * transform.aspect_ratio.unwrap_or(aspect)),
        (Some(value), None) => height = Some(value / transform.aspect_ratio.unwrap_or(aspect)),
        _ => {}
    }
    let mut width = width.unwrap_or(1.0) * transform.dpr;
    let mut height = height.unwrap_or(1.0) * transform.dpr;
    width = width.min(f64::from(options.max_width));
    height = height.min(f64::from(options.max_height));
    match transform.fit {
        Fit::Scale | Fit::Fill => Some((dim(width), dim(height), Fit::Fill)),
        Fit::Crop => Some((dim(width), dim(height), Fit::Crop)),
        Fit::Min => {
            let scale =
                (f64::from(source_width) / width).min(f64::from(source_height) / height).min(1.0);
            Some((dim(width * scale), dim(height * scale), Fit::Crop))
        }
        Fit::Max | Fit::Clip => {
            let mut scale =
                (width / f64::from(source_width)).min(height / f64::from(source_height));
            if transform.fit == Fit::Max {
                scale = scale.min(1.0);
            }
            Some((
                dim(f64::from(source_width) * scale),
                dim(f64::from(source_height) * scale),
                Fit::Fill,
            ))
        }
    }
}

fn crop_cover(image: &DynamicImage, width: u32, height: u32, position: Position) -> DynamicImage {
    let resized = image.resize_exact(
        {
            let scale = f64::from(width) / f64::from(image.width());
            let other = f64::from(image.height()) * scale;
            if other >= f64::from(height) {
                width
            } else {
                dim(f64::from(image.width()) * f64::from(height) / f64::from(image.height()))
            }
        },
        {
            let scale = f64::from(width) / f64::from(image.width());
            let other = f64::from(image.height()) * scale;
            if other >= f64::from(height) { dim(other) } else { height }
        },
        FilterType::Lanczos3,
    );
    let x = match position {
        Position::TopLeft | Position::Left | Position::BottomLeft => 0,
        Position::TopRight | Position::Right | Position::BottomRight => {
            resized.width().saturating_sub(width)
        }
        _ => resized.width().saturating_sub(width) / 2,
    };
    let y = match position {
        Position::TopLeft | Position::Top | Position::TopRight => 0,
        Position::BottomLeft | Position::Bottom | Position::BottomRight => {
            resized.height().saturating_sub(height)
        }
        _ => resized.height().saturating_sub(height) / 2,
    };
    imageops::crop_imm(&resized, x, y, width, height).to_image().into()
}

fn adjust_colors(image: &DynamicImage, transform: &Transform) -> DynamicImage {
    if transform.brightness.is_none()
        && transform.saturation.is_none()
        && transform.hue.is_none()
        && transform.tint.is_none()
    {
        return image.clone();
    }
    let mut rgba = image.to_rgba8();
    for pixel in rgba.pixels_mut() {
        let [r, g, b, a] = pixel.0;
        let (mut h, mut s, mut v) = rgb_to_hsv(r, g, b);
        if let Some(brightness) = transform.brightness {
            v = (v * brightness).clamp(0.0, 1.0);
        }
        if let Some(saturation) = transform.saturation {
            s = (s * saturation).clamp(0.0, 1.0);
        }
        if let Some(hue) = transform.hue {
            h = (h + hue).rem_euclid(360.0);
        }
        let (mut red, mut green, mut blue) = hsv_to_rgb(h, s, v);
        if let Some(tint) = transform.tint {
            let alpha = f32::from(tint.a) / 255.0;
            red = red * (1.0 - alpha) + f32::from(tint.r) * (red / 255.0) * alpha;
            green = green * (1.0 - alpha) + f32::from(tint.g) * (green / 255.0) * alpha;
            blue = blue * (1.0 - alpha) + f32::from(tint.b) * (blue / 255.0) * alpha;
        }
        pixel.0 = [red.round() as u8, green.round() as u8, blue.round() as u8, a];
    }
    DynamicImage::ImageRgba8(rgba)
}

fn rgb_to_hsv(r: u8, g: u8, b: u8) -> (f32, f32, f32) {
    let r = f32::from(r) / 255.0;
    let g = f32::from(g) / 255.0;
    let b = f32::from(b) / 255.0;
    let max = r.max(g).max(b);
    let min = r.min(g).min(b);
    let delta = max - min;
    let hue = if delta == 0.0 {
        0.0
    } else if max == r {
        60.0 * (((g - b) / delta) % 6.0)
    } else if max == g {
        60.0 * ((b - r) / delta + 2.0)
    } else {
        60.0 * ((r - g) / delta + 4.0)
    };
    let saturation = if max == 0.0 { 0.0 } else { delta / max };
    (hue.rem_euclid(360.0), saturation, max)
}

fn hsv_to_rgb(h: f32, s: f32, v: f32) -> (f32, f32, f32) {
    let c = v * s;
    let x = c * (1.0 - ((h / 60.0) % 2.0 - 1.0).abs());
    let m = v - c;
    let (r, g, b) = match (h / 60.0) as u32 {
        0 => (c, x, 0.0),
        1 => (x, c, 0.0),
        2 => (0.0, c, x),
        3 => (0.0, x, c),
        4 => (x, 0.0, c),
        _ => (c, 0.0, x),
    };
    ((r + m) * 255.0, (g + m) * 255.0, (b + m) * 255.0)
}

fn encode(
    image: &DynamicImage,
    format: OutputFormat,
    quality: u8,
    lossless: Option<bool>,
) -> Option<(Vec<u8>, &'static str)> {
    let mut out = Vec::new();
    match format {
        OutputFormat::Jpeg => {
            let mut encoder = JpegEncoder::new_with_quality(Cursor::new(&mut out), quality);
            encoder.encode_image(&image.to_rgb8()).ok()?;
        }
        OutputFormat::Png => {
            image.write_to(&mut Cursor::new(&mut out), ImageFormat::Png).ok()?;
        }
        OutputFormat::WebP => {
            // `image` ships a lossless WebP encoder; `quality`/`lossless` only
            // affect formats whose encoder exposes them.
            let _ = (quality, lossless);
            let rgba = image.to_rgba8();
            let mut cursor = Cursor::new(&mut out);
            let encoder = WebPEncoder::new_lossless(&mut cursor);
            encoder
                .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
                .ok()?;
        }
        OutputFormat::Avif => {
            let mut cursor = Cursor::new(&mut out);
            let encoder = AvifEncoder::new_with_speed_quality(&mut cursor, 4, quality);
            let rgba = image.to_rgba8();
            encoder
                .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
                .ok()?;
        }
        OutputFormat::Gif => {
            image.write_to(&mut Cursor::new(&mut out), ImageFormat::Gif).ok()?;
        }
        OutputFormat::Bmp => {
            image.write_to(&mut Cursor::new(&mut out), ImageFormat::Bmp).ok()?;
        }
    }
    Some((out, format.content_type()))
}

fn source_format(content_type: Option<&str>) -> Option<OutputFormat> {
    content_type
        .and_then(|content_type| content_type.strip_prefix("image/"))
        .and_then(OutputFormat::parse)
}

fn extension_format(pathname: &str) -> Option<OutputFormat> {
    let extension = pathname.rsplit_once('.')?.1.to_ascii_lowercase();
    OutputFormat::parse(&extension)
}

fn guessed_format(bytes: &[u8]) -> Option<OutputFormat> {
    match image::guess_format(bytes).ok()? {
        ImageFormat::Jpeg => Some(OutputFormat::Jpeg),
        ImageFormat::Png => Some(OutputFormat::Png),
        ImageFormat::WebP => Some(OutputFormat::WebP),
        ImageFormat::Gif => Some(OutputFormat::Gif),
        ImageFormat::Bmp => Some(OutputFormat::Bmp),
        ImageFormat::Avif => Some(OutputFormat::Avif),
        _ => None,
    }
}

fn decode_content_encoding(
    wire: &[u8],
    content_encoding: Option<&str>,
    cap: usize,
) -> Option<Vec<u8>> {
    let mut bytes = wire.to_vec();
    let encodings: Vec<String> = content_encoding
        .unwrap_or_default()
        .to_ascii_lowercase()
        .split(',')
        .map(|part| part.trim().to_owned())
        .collect();
    for encoding in encodings.iter().rev() {
        match encoding.as_str() {
            "" | "identity" => {}
            "gzip" => {
                bytes = read_capped(flate2::read::GzDecoder::new(bytes.as_slice()), cap)?;
            }
            "deflate" => {
                bytes = read_capped(flate2::read::ZlibDecoder::new(bytes.as_slice()), cap)?;
            }
            "br" => {
                bytes = read_capped(brotli::Decompressor::new(bytes.as_slice(), 4096), cap)?;
            }
            _ => return None,
        }
    }
    Some(bytes)
}

fn read_capped(reader: impl std::io::Read, cap: usize) -> Option<Vec<u8>> {
    use std::io::Read as _;
    let mut out = Vec::new();
    reader
        .take(u64::try_from(cap).unwrap_or(u64::MAX).saturating_add(1))
        .read_to_end(&mut out)
        .ok()?;
    (out.len() <= cap).then_some(out)
}

fn transform_key(
    pathname: &str,
    transform: &Transform,
    format: OutputFormat,
    quality: u8,
    image: &[u8],
) -> String {
    let tint =
        transform.tint.map_or_else(String::new, |tint| format!("{}.{}.{}", tint.r, tint.g, tint.b));
    let background = transform.background.map_or_else(String::new, |color| {
        format!("{}.{}.{}.{}", color.r, color.g, color.b, color.a)
    });
    let canonical = format!(
        "{:?}|{:?}|{:?}|{:?}|{:?}|{}|{:?}|{}|{:?}|{:?}|{}|{}|{:?}|{:?}|{:?}|{}|{:?}|{}|{}|{}",
        transform.width,
        transform.height,
        transform.fit,
        transform.position,
        transform.aspect_ratio,
        transform.dpr,
        format,
        quality,
        transform.lossless,
        transform.blur,
        transform.sharpen,
        transform.grayscale,
        transform.brightness,
        transform.saturation,
        transform.hue,
        tint,
        transform.rotate,
        transform.flip,
        transform.flop,
        background,
    );
    let mut hasher = Sha256::new();
    hasher.update(image);
    format!("{pathname}|{canonical}|{}", hex(&hasher.finalize()))
}

/// A transformed representation ready to replace the upstream response.
pub(crate) struct Transformed {
    pub bytes: Bytes,
    pub content_type: &'static str,
    pub hit: bool,
    pub vary_accept: bool,
}

/// Transform one upstream image. `None` means the original bytes must be served
/// unchanged (TS's pass-through contract).
pub(crate) fn transform(
    pathname: &str,
    search: &str,
    accept: Option<&str>,
    content_type: Option<&str>,
    content_encoding: Option<&str>,
    source: &[u8],
    options: &ResolvedImgx,
) -> Option<Transformed> {
    let parsed = parse(search)?;
    if source.len() > options.max_input_bytes {
        return None;
    }
    let content_type = content_type
        .and_then(|value| value.split(';').next())
        .map(|value| value.trim().to_ascii_lowercase());
    if let Some(content_type) = &content_type
        && !matches!(
            content_type.as_str(),
            "image/jpeg"
                | "image/jpg"
                | "image/png"
                | "image/gif"
                | "image/bmp"
                | "image/webp"
                | "image/avif"
        )
    {
        return None;
    }
    if content_type.is_none() && extension_format(pathname).is_none() {
        return None;
    }
    let bytes = decode_content_encoding(source, content_encoding, options.max_input_bytes)?;
    let Ok(image) = image::load_from_memory(&bytes) else {
        return None;
    };
    let source_format = guessed_format(&bytes)
        .or_else(|| source_format(content_type.as_deref()))
        .unwrap_or(OutputFormat::Png);
    let format = parsed
        .format
        .or_else(|| {
            (parsed.auto_format && accept.is_some_and(|accept| accept.contains("image/webp")))
                .then_some(OutputFormat::WebP)
        })
        .or(Some(source_format))
        .unwrap_or(OutputFormat::Png);
    let quality = parsed.quality.unwrap_or(options.quality);
    let key = transform_key(pathname, &parsed, format, quality, &bytes);
    if let Some(cache) = &options.cache
        && let Some((bytes, content_type)) = cache.get(&key)
    {
        return Some(Transformed {
            bytes,
            content_type,
            hit: true,
            vary_accept: parsed.auto_format && parsed.format.is_none(),
        });
    }
    let mut image = image;
    if let Some(rotate) = parsed.rotate {
        let normalized = rotate.rem_euclid(360.0).round() as i32;
        image = match normalized {
            90 => DynamicImage::ImageRgba8(imageops::rotate90(&image.to_rgba8())),
            180 => DynamicImage::ImageRgba8(imageops::rotate180(&image.to_rgba8())),
            270 => DynamicImage::ImageRgba8(imageops::rotate270(&image.to_rgba8())),
            _ => image,
        };
    }
    if parsed.flip {
        image = image.fliph();
    }
    if parsed.flop {
        image = image.flipv();
    }
    if let Some((width, height, fit)) = plan_resize(image.width(), image.height(), &parsed, options)
    {
        image = match fit {
            Fit::Crop => crop_cover(&image, width, height, parsed.position),
            Fit::Fill if parsed.fit == Fit::Fill => {
                image.resize(width, height, FilterType::Lanczos3)
            }
            _ => image.resize_exact(width, height, FilterType::Lanczos3),
        };
    }
    if let Some(sigma) = parsed.blur {
        image = image.blur(sigma);
    }
    if parsed.sharpen {
        image = image.unsharpen(1.0, 1);
    }
    if parsed.grayscale {
        image = image.grayscale();
    }
    image = adjust_colors(&image, &parsed);
    let (bytes, content_type) = encode(&image, format, quality, parsed.lossless)?;
    let bytes = Bytes::from(bytes);
    if let Some(cache) = &options.cache {
        cache.set(key, bytes.clone(), content_type);
    }
    Some(Transformed {
        bytes,
        content_type,
        hit: false,
        vary_accept: parsed.auto_format && parsed.format.is_none(),
    })
}

fn hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_dimensions_and_fit() {
        let transform = parse("?w=200&h=1200&q=80&format=webp").expect("transform");
        assert_eq!(transform.width, Some(200.0));
        assert_eq!(transform.height, Some(1200.0));
        assert_eq!(transform.quality, Some(80));
        assert_eq!(transform.format, Some(OutputFormat::WebP));
        assert_eq!(transform.fit, Fit::Clip);
        assert_eq!(parse("?fit=crop").map(|transform| transform.width), None);
        assert!(parse("?v=1").is_none());
    }

    #[test]
    fn fit_math_matches_the_baseline() {
        let options = ResolvedImgx {
            quality: 80,
            max_width: 8192,
            max_height: 8192,
            max_input_bytes: 1024,
            cache: None,
        };
        let transform = parse("?w=100&h=100&fit=max").expect("transform");
        assert_eq!(plan_resize(50, 25, &transform, &options), Some((50, 25, Fit::Fill)));
        let transform = parse("?w=100&h=100&fit=min").expect("transform");
        assert_eq!(plan_resize(50, 25, &transform, &options), Some((25, 25, Fit::Crop)));
        let transform = parse("?w=100&h=100&fit=crop").expect("transform");
        assert_eq!(plan_resize(50, 25, &transform, &options), Some((100, 100, Fit::Crop)));
    }

    #[test]
    fn transforms_png_dimensions_and_content_type() {
        let image = image::RgbaImage::from_pixel(4, 2, image::Rgba([255, 0, 0, 255]));
        let mut source = Vec::new();
        image.write_to(&mut Cursor::new(&mut source), ImageFormat::Png).expect("png");
        let options = ResolvedImgx {
            quality: 80,
            max_width: 8192,
            max_height: 8192,
            max_input_bytes: 1024,
            cache: Some(Arc::new(ImgxCache::new(1024 * 1024, 4))),
        };
        let first = transform("/a.png", "?w=2", None, Some("image/png"), None, &source, &options)
            .expect("transform");
        assert_eq!(first.content_type, "image/png");
        assert!(!first.hit);
        let image = image::load_from_memory(&first.bytes).expect("decode");
        assert_eq!((image.width(), image.height()), (2, 1));
        let second = transform("/a.png", "?w=2", None, Some("image/png"), None, &source, &options)
            .expect("cache");
        assert!(second.hit);
    }

    #[test]
    fn fill_never_pads_and_avif_encodes() {
        let image = image::RgbaImage::from_pixel(4, 2, image::Rgba([255, 0, 0, 255]));
        let mut source = Vec::new();
        image.write_to(&mut Cursor::new(&mut source), ImageFormat::Png).expect("png");
        let options = ResolvedImgx {
            quality: 80,
            max_width: 8192,
            max_height: 8192,
            max_input_bytes: 1024 * 1024,
            cache: None,
        };
        let fill = transform(
            "/a.png",
            "?w=8&h=8&fit=fill&fm=png",
            None,
            Some("image/png"),
            None,
            &source,
            &options,
        )
        .expect("fill");
        let decoded = image::load_from_memory(&fill.bytes).expect("decode");
        assert_eq!((decoded.width(), decoded.height()), (8, 4));
        let avif =
            transform("/a.png", "?w=2&fm=avif", None, Some("image/png"), None, &source, &options)
                .expect("avif");
        assert_eq!(avif.content_type, "image/avif");
        assert_eq!(image::guess_format(&avif.bytes).ok(), Some(ImageFormat::Avif));
    }

    #[test]
    fn auto_format_negotiates_and_sets_vary() {
        let image = image::RgbaImage::from_pixel(4, 2, image::Rgba([255, 0, 0, 255]));
        let mut source = Vec::new();
        image.write_to(&mut Cursor::new(&mut source), ImageFormat::Png).expect("png");
        let options = ResolvedImgx {
            quality: 80,
            max_width: 8192,
            max_height: 8192,
            max_input_bytes: 1024 * 1024,
            cache: None,
        };
        let webp = transform(
            "/a.png",
            "?w=2&auto=format",
            Some("image/webp,*/*"),
            Some("image/png"),
            None,
            &source,
            &options,
        )
        .expect("webp");
        assert_eq!(webp.content_type, "image/webp");
        assert!(webp.vary_accept);
        let png = transform(
            "/a.png",
            "?w=2&auto=format",
            Some("text/html"),
            Some("image/png"),
            None,
            &source,
            &options,
        )
        .expect("png");
        assert_eq!(png.content_type, "image/png");
        assert!(png.vary_accept);
    }
}
