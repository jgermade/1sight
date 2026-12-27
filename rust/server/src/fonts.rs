//! The fonts that an app declares, in `fonts` of `onesight.json`. They are fields that are checked, and the `@font-face` is written here:
//! nobody writes CSS in them.

use std::collections::BTreeSet;
use std::io::{self, Read};
use std::path::Path;
use std::sync::LazyLock;

use indexmap::IndexMap;
use onesight_core::json::{print_json, quote};
use onesight_export::ExportResult;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::exports::is_own;
use crate::files::load_project;
use crate::images::is_kind;
use crate::paths::{decode, descendants, encode_path, extension, relative};
use crate::settings::{SETTINGS, check_margin, load_settings};
use crate::site::{Site, load_site};
use crate::workspace::{Outcome, Reason, Session, refuse};

/// What a change is called in the history.
const FONTS: &str = "the fonts";
const MARGIN: &str = "the margin";

const KINDS: [&str; 4] = [".woff2", ".woff", ".ttf", ".otf"];
const WIDTHS: [&str; 9] =
    ["normal", "ultra-condensed", "extra-condensed", "condensed", "semi-condensed", "semi-expanded", "expanded", "extra-expanded", "ultra-expanded"];
const DISPLAYS: [&str; 5] = ["auto", "block", "swap", "fallback", "optional"];
const MAX_FAMILIES: usize = 50;
/// A font for Chinese or Japanese comes in more than a hundred.
const MAX_FILES: usize = 200;
const MAX_LISTED: usize = 50;

/// The files of each family, by its name.
pub type Fonts = IndexMap<String, Vec<Font>>;

/// A file of a family. What is here is right for CSS, because there is no other way to make one.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(try_from = "Value", rename_all = "camelCase")]
pub struct Font {
    /// Its address in the site.
    src: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    weight: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    stretch: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    display: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unicode_range: Option<String>,
}

impl TryFrom<Value> for Font {
    type Error = String;

    fn try_from(value: Value) -> Result<Self, String> {
        let Some(fields) = value.as_object() else { return Err("A file is an object with its \"src\".".into()) };
        let known = ["src", "weight", "style", "stretch", "display", "unicodeRange"];
        if let Some(key) = fields.keys().find(|key| !known.contains(&key.as_str())) {
            return Err(format!("Unrecognized key: {}. There are: {}.", quote(key), known.join(", ")));
        }
        let field = |name: &str, read: fn(&str) -> Option<String>, what: &str| -> Result<Option<String>, String> {
            let given = match fields.get(name) {
                None => return Ok(None),
                Some(Value::Number(number)) if name == "weight" => number.to_string(),
                Some(given) => given.as_str().unwrap_or_default().to_owned(),
            };
            read(&given).map(Some).ok_or_else(|| format!("\"{name}\" is {what}."))
        };
        let place = "the address of a .woff2, .woff, .ttf or .otf of the site, such as \"/fonts/inter.woff2\", and not of another one";
        Ok(Self {
            src: field("src", read_address, place)?.ok_or_else(|| format!("\"src\" is missing. It is {place}."))?,
            weight: field("weight", read_weight, "a number from 1 to 1000, or two for a variable font, as in \"100 900\"")?,
            style: field("style", read_style, "\"normal\", \"italic\" or \"oblique\", which can have one or two angles, as in \"oblique 0deg 10deg\"")?,
            stretch: field("stretch", read_stretch, "a percentage, two for a variable font, as in \"62% 125%\", or a word such as \"condensed\"")?,
            display: field("display", |text| one_of(text, &DISPLAYS), "\"auto\", \"block\", \"swap\", \"fallback\" or \"optional\"")?,
            unicode_range: field("unicodeRange", read_ranges, "a list as \"U+0000-00FF, U+0131, U+4??\"")?,
        })
    }
}

fn one_of(text: &str, words: &[&str]) -> Option<String> {
    let text = text.trim().to_ascii_lowercase();
    words.contains(&text.as_str()).then_some(text)
}

/// A path of the site written as an address, always in the same way.
fn read_address(text: &str) -> Option<String> {
    let path = decode(text.strip_prefix('/').filter(|_| !text.contains(['?', '#']))?)?;
    let is_plain = |part: &str| !part.is_empty() && !part.starts_with(['.', '@']) && !part.contains(['\\', ':']) && !part.contains(char::is_control);
    (path.split('/').all(is_plain) && KINDS.contains(&extension(&path).as_str())).then(|| format!("/{}", encode_path(&path)))
}

fn number(text: &str) -> Option<f64> {
    let digits = text.strip_prefix('-').unwrap_or(text);
    let is_plain = digits.split('.').all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit())) && digits.matches('.').count() <= 1;
    text.parse().ok().filter(|_| is_plain)
}

/// One value, or two from the lowest.
fn read_range(text: &str, limits: (f64, f64), read: impl Fn(&str) -> Option<f64>) -> Option<String> {
    let words: Vec<&str> = text.split_ascii_whitespace().collect();
    let values = words.iter().map(|word| read(word).filter(|value| (limits.0..=limits.1).contains(value))).collect::<Option<Vec<f64>>>()?;
    (matches!(values.len(), 1 | 2) && values.is_sorted()).then(|| words.join(" "))
}

fn read_weight(text: &str) -> Option<String> {
    one_of(text, &["normal", "bold"]).or_else(|| read_range(text, (1.0, 1000.0), |word| number(word).filter(|_| !word.contains('.'))))
}

fn read_style(text: &str) -> Option<String> {
    let text = text.trim().to_ascii_lowercase();
    if let Some(angles) = text.strip_prefix("oblique ") {
        return read_range(angles, (-90.0, 90.0), |word| number(word.strip_suffix("deg")?)).map(|angles| format!("oblique {angles}"));
    }
    one_of(&text, &["normal", "italic", "oblique"])
}

fn read_stretch(text: &str) -> Option<String> {
    one_of(text, &WIDTHS).or_else(|| read_range(text, (1.0, 1000.0), |word| number(word.strip_suffix('%')?)))
}

fn read_ranges(text: &str) -> Option<String> {
    let read = |range: &str| -> Option<String> {
        let range = range.trim().to_ascii_uppercase();
        let points = range.strip_prefix("U+")?;
        let point = |text: &str| u32::from_str_radix(text, 16).ok().filter(|point| *point <= 0x10_ffff);
        let is_hex = |text: &str| (1..=6).contains(&text.len()) && text.bytes().all(|byte| byte.is_ascii_hexdigit());
        let is_right = match points.split_once('-') {
            Some((first, last)) => is_hex(first) && is_hex(last) && point(first)? <= point(last)?,
            None => {
                let start = points.trim_end_matches('?');
                let (first, last) = (points.replace('?', "0"), points.replace('?', "F"));
                (start.is_empty() || is_hex(start)) && is_hex(&first) && point(&last).is_some()
            }
        };
        is_right.then_some(range)
    };
    Some(text.split(',').map(read).collect::<Option<Vec<_>>>()?.join(", "))
}

fn check_family(name: &str) -> Result<(), String> {
    let is_right = |c: char| c.is_alphanumeric() || " -_.&+'".contains(c);
    let has_name = name.contains(char::is_alphanumeric) && name.trim() == name && name.chars().count() <= 100;
    if has_name && name.chars().all(is_right) { Ok(()) } else { Err("The name of a family has letters, digits, spaces and - _ . & + ', up to 100.".into()) }
}

/// The files of a family, or the first thing that is wrong and where.
fn read_family(name: &str, files: &Value) -> Result<Vec<Font>, String> {
    check_family(name)?;
    let files = files.as_array().ok_or("A family is a list of files, each one with its \"src\".")?;
    if !(1..=MAX_FILES).contains(&files.len()) {
        return Err(format!("A family has between 1 and {MAX_FILES} files."));
    }
    files.iter().enumerate().map(|(index, file)| Font::try_from(file.clone()).map_err(|problem| format!("File {}: {problem}", index + 1))).collect()
}

/// What is wrong in the settings.
pub fn check_fonts(families: &Map<String, Value>, add: &mut impl FnMut(&str, &str)) {
    if families.len() > MAX_FAMILIES {
        add("", &format!("There are at most {MAX_FAMILIES} families."));
    }
    for (name, files) in families {
        if let Err(problem) = read_family(name, files) {
            add(name, &problem);
        }
    }
}

impl Font {
    fn to_css(&self, family: &str) -> String {
        let mut css = format!("@font-face {{ font-family: \"{family}\"; src: url(\"{}\");", self.src);
        let fields = [
            ("font-weight", &self.weight),
            ("font-style", &self.style),
            ("font-stretch", &self.stretch),
            ("font-display", &self.display),
            ("unicode-range", &self.unicode_range),
        ];
        for (property, value) in fields {
            if let Some(value) = value {
                css += &format!(" {property}: {value};");
            }
        }
        css + " }"
    }

    /// Why its file cannot be used.
    fn problem(&self, site: &Site) -> io::Result<Option<String>> {
        let src = &self.src;
        if site.public_directory.is_none() {
            return Ok(Some(format!("There is no place for \"{src}\": {SETTINGS} does not say which directory is \"public\".")));
        }
        let Some((path, _)) = site.find_file(src) else { return Ok(Some(format!("The site has no \"{src}\"."))) };
        let mut start = Vec::new();
        std::fs::File::open(path)?.take(8).read_to_end(&mut start)?;
        Ok((!is_kind(&extension(src), &start)).then(|| format!("\"{src}\" is not a font, or not of the kind that its name says.")))
    }
}

/// The styles that declare the fonts whose file is there, and what is wrong with the others.
pub fn styles_of(fonts: &Fonts, site: &Site) -> io::Result<(String, Vec<String>)> {
    let (mut styles, mut problems) = (String::new(), Vec::new());
    for (family, files) in fonts {
        for font in files {
            match font.problem(site)? {
                None => styles += &format!("\n{}", font.to_css(family)),
                Some(problem) => problems.push(format!("{SETTINGS} fonts {family}: {problem}")),
            }
        }
    }
    Ok((styles, problems))
}

/// The style sheet that goes with the code, because a site does not have the fonts of the design.
pub struct FontSheet {
    css: String,
    families: Vec<String>,
}

pub const FONT_SHEET: &str = "fonts.css";

/// `None` if there are no fonts to declare.
pub fn font_sheet(directory: &Path, fonts: &Fonts) -> io::Result<Option<FontSheet>> {
    if fonts.is_empty() {
        return Ok(None);
    }
    let css = load_site(directory)?.fonts;
    let css = format!("/* Generated by onesight. Changes here are lost: the fonts are in {SETTINGS}. */\n{}\n", css.trim_start());
    let families = fonts.keys().filter(|family| css.contains(&format!("\"{family}\""))).cloned().collect::<Vec<_>>();
    Ok((!families.is_empty()).then_some(FontSheet { css, families }))
}

impl FontSheet {
    /// Puts it next to the components, unless the user has a file with its name. `now` is what there is.
    pub fn add_to(&self, code: &mut ExportResult, now: Option<&[u8]>) {
        let families = self.families.join(", ");
        if now.is_some_and(|now| !is_own(now)) {
            code.warnings.push(format!("{FONT_SHEET} is yours, and it is not changed. The design needs these fonts: {families}."));
            return;
        }
        code.files.insert(FONT_SHEET.into(), self.css.clone());
        code.warnings.push(format!("Import {FONT_SHEET} once in the site. It declares the fonts of the design: {families}."));
    }
}

/// What can be set of the site, for who does not see the files.
pub struct SiteSettings {
    pub fonts: Fonts,
    pub margin: Option<u32>,
    /// Families that the styles of the user declare.
    pub others: BTreeSet<String>,
    /// Files of fonts that nothing uses.
    pub unused: Vec<String>,
    pub problems: Vec<String>,
}

pub fn site_settings(directory: &Path) -> io::Result<SiteSettings> {
    static FACE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"(?i)@font-face\s*\{[^}]*?font-family\s*:\s*["']?([^;}"']+)"#).expect("the pattern is written here"));
    let (settings, site) = (load_settings(directory)?.settings, load_site(directory)?);
    let named = FACE.captures_iter(&site.styles).map(|found| found[1].trim().to_owned());
    let others = named.filter(|name| !settings.fonts.contains_key(name)).collect();
    let mut unused = Vec::new();
    if let Some(public) = &site.public_directory {
        let is_font = |name: &str| KINDS.contains(&extension(name).as_str());
        for file in descendants(public)?.into_iter().filter(|file| file.is_file && is_font(&file.name)) {
            let address = format!("/{}", encode_path(&relative(public, &file.path)));
            // Styles name it from the site, or from their own file.
            let is_used = site.styles.contains(&address) || site.styles.contains(&encode_path(&relative(&site.root, &file.path)));
            if !is_used && unused.len() < MAX_LISTED {
                unused.push(address);
            }
        }
    }
    Ok(SiteSettings { fonts: settings.fonts, margin: settings.margin, others, unused, problems: site.problems })
}

impl Session<'_> {
    /// Changes the files of a family, or takes it away without them. The files stay in the site.
    pub fn set_font(&mut self, family: &str, files: Option<&Value>) -> Outcome {
        let project = load_project(self.directory)?;
        let loaded = load_settings(self.directory)?;
        if let Some(problem) = loaded.problems.first() {
            return refuse(Reason::Invalid, &project, problem);
        }
        let mut fonts = loaded.settings.fonts;
        let family = family.trim();
        // For CSS they are the same.
        if let Some(known) = fonts.keys().find(|known| *known != family && known.to_lowercase() == family.to_lowercase()) {
            return refuse(Reason::Invalid, &project, format!("It is declared as \"{known}\"."));
        }
        if let Some(files) = files {
            let files = match read_family(family, files) {
                Ok(files) => files,
                Err(problem) => return refuse(Reason::Invalid, &project, problem),
            };
            let site = load_site(self.directory)?;
            for font in &files {
                if let Some(problem) = font.problem(&site)? {
                    return refuse(Reason::Invalid, &project, problem);
                }
            }
            fonts.insert(family.into(), files);
            if fonts.len() > MAX_FAMILIES {
                return refuse(Reason::Invalid, &project, format!("There are at most {MAX_FAMILIES} families."));
            }
        } else if fonts.shift_remove(family).is_none() {
            return refuse(Reason::Missing, &project, format!("{} is not declared in {SETTINGS}.", quote(family)));
        }
        let value = if fonts.is_empty() { None } else { Some(print_json(&serde_json::to_value(fonts).map_err(io::Error::other)?)) };
        self.save_setting(project, FONTS, "fonts", value.as_deref())
    }

    /// The space around a component, or the usual one without a value.
    pub fn set_margin(&mut self, margin: Option<&Value>) -> Outcome {
        let project = load_project(self.directory)?;
        let mut problem = load_settings(self.directory)?.problems.into_iter().next();
        if let Some(margin) = margin {
            check_margin(margin, &mut |message| problem = problem.take().or_else(|| Some(message.into())));
        }
        if let Some(problem) = problem {
            return refuse(Reason::Invalid, &project, problem);
        }
        self.save_setting(project, MARGIN, "margin", margin.map(Value::to_string).as_deref())
    }
}
