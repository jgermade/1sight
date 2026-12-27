use std::io;
use std::path::{Path, PathBuf};

use indexmap::{IndexMap, IndexSet};
use onesight_core::content::ProjectContent;
use serde_json::Value;

use crate::paths::{descendants, extension, read_optional, relative, within};
use crate::settings::load_settings;
use crate::yaml;

/// One file with texts, as it is written.
#[derive(Clone, Debug)]
pub struct ContentFile {
    /// The real one.
    pub path: PathBuf,
    pub text: String,
}

/// The texts of the site, which its own code also reads.
#[derive(Clone, Debug, Default)]
pub struct Content {
    /// `None` if the settings do not say where they are.
    pub data: Option<ProjectContent>,
    /// Only what each language has in its files.
    pub own: IndexMap<String, IndexMap<String, Value>>,
    /// The directory of each language, which can be missing.
    pub directories: IndexMap<String, PathBuf>,
    /// By language and path.
    pub files: IndexMap<String, IndexMap<String, ContentFile>>,
    pub problems: Vec<String>,
    /// Directories with these files.
    pub watched: IndexSet<PathBuf>,
}

pub fn load_content(directory: &Path) -> io::Result<Content> {
    let loaded = load_settings(directory)?;
    let Some(settings) = &loaded.settings.content else { return Ok(Content::default()) };
    let mut content = Content::default();
    let mut data = IndexMap::new();
    let mut broken = Vec::new();
    let languages: IndexSet<&String> = settings.languages.iter().collect();
    for language in &languages {
        let mut texts = IndexMap::new();
        let mut values = IndexMap::new();
        let path = settings.path_for(language);
        match loaded.locate(&path) {
            // The first translation makes it.
            Err(_)
                if !content.files.is_empty()
                    && let Some(base) = loaded.locate_new(&path) =>
            {
                content.directories.insert((*language).clone(), base);
            }
            Err(problem) => content.problems.push(problem),
            Ok(base) => {
                content.watched.insert(base.clone());
                content.directories.insert((*language).clone(), base.clone());
                for child in descendants(&base).unwrap_or_default().into_iter().filter(|child| matches!(extension(&child.name).as_str(), ".yml" | ".yaml")) {
                    let Some(path) = within(&loaded.root, &child.path) else { continue };
                    let Ok(Some(text)) = read_optional(&path) else { continue };
                    content.watched.extend(child.path.parent().map(Path::to_path_buf));
                    let file = relative(&base, &child.path);
                    match yaml::read(&text) {
                        Ok(value) => drop(values.insert(file.clone(), value)),
                        Err(error) => {
                            content.problems.push(format!("{}: {error}", relative(&loaded.root, &path)));
                            broken.push(((*language).clone(), file.clone()));
                        }
                    }
                    texts.insert(file, ContentFile { path, text });
                }
            }
        }
        content.files.insert((*language).clone(), texts);
        data.insert((*language).clone(), values);
    }
    let mut filled = ProjectContent::new(languages.into_iter().cloned().collect(), data.clone());
    for (language, file) in broken {
        // What it has is not known, so it is an error and not something to translate.
        filled.files.get_mut(&language).and_then(|files| files.shift_remove(&file));
        if let Some(pending) = filled.pending.get_mut(&language) {
            pending.retain(|reference| reference.file != file);
        }
    }
    filled.pending.retain(|_, pending| !pending.is_empty());
    content.data = Some(filled);
    content.own = data;
    Ok(content)
}
