//! The code of a design in a repository, as a pull request.

use std::collections::HashMap;
use std::io;
use std::path::{Path, PathBuf};

use base64::Engine;
use base64::prelude::BASE64_STANDARD;
use indexmap::{IndexMap, IndexSet};
use onesight_core::model::{CompiledProject, compile_project};
use onesight_core::project::ProjectSource;
use onesight_core::validate::is_view_name;
use onesight_export::Target;
use ring::digest::{SHA1_FOR_LEGACY_USE_ONLY, digest};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{Client, Failure, failure, is_branch};
use crate::exports::{PAGE, code_of, is_of, is_own, page_after, views_with_code};
use crate::files::load_layers;
use crate::paths::{decode, descendants, encode_path, relative};
use crate::settings::{ExportSettings, Render, check_export};
use crate::site::{BRAND_FILES, is_shown, load_site};

type Result<T> = std::result::Result<T, Failure>;

/// Where a design goes, and how.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Place {
    pub repository: String,
    /// The one that the pull requests are for.
    pub branch: String,
    pub target: Target,
    /// As the ones of `export` in `onesight.json`, from the root of the repository.
    pub settings: Value,
    /// The directory that the site serves at `/`, for the images.
    pub public: String,
}

impl Place {
    /// What is wrong with it, before asking GitHub.
    pub fn check(&self) -> std::result::Result<ExportSettings, String> {
        let name = serde_json::to_value(self.target).unwrap_or_default();
        let mut problems = Vec::new();
        check_export(name.as_str().unwrap_or_default(), &self.settings, &mut |key, message| problems.push(format!("{key} {message}").trim_start().to_owned()));
        if let Some(problem) = problems.into_iter().next() {
            return Err(problem);
        }
        let settings: ExportSettings = serde_json::from_value(self.settings.clone()).map_err(|error| error.to_string())?;
        for path in [Some(&settings.to), settings.pages.as_ref(), Some(&self.public)].into_iter().flatten() {
            if !is_inside(path) {
                return Err(format!("\"{path}\" has to be a directory of the repository, as in src/design."));
            }
        }
        // The images and the pages are of the user too: nothing is deleted there.
        if self.public == settings.to || settings.pages.as_ref() == Some(&settings.to) {
            return Err(format!("\"{}\" needs to be only for the code.", settings.to));
        }
        Ok(settings)
    }
}

/// A directory of the repository. The ones with a dot are for other things, such as what GitHub runs.
fn is_inside(path: &str) -> bool {
    path.len() <= 200
        && path.split('/').all(|part| !part.is_empty() && !part.starts_with('.') && !part.contains(['\\', '\0']) && !part.chars().any(char::is_control))
}

/// A design as it was when it was read.
pub struct Design {
    source: ProjectSource,
    project: CompiledProject,
    /// The files that the site serves, by their path from its directory. The ones of the brand are in `@brand`, which is their address.
    files: Vec<(String, PathBuf)>,
}

/// With errors in the design, it says them.
pub fn read_design(directory: &Path) -> io::Result<std::result::Result<Design, String>> {
    let source = load_layers(directory)?.project;
    let project = match compile_project(&source) {
        Ok(project) => project,
        Err(found) => {
            let first = found.first().map(|error| format!("{}: {}", error.file, error.diagnostic.message)).unwrap_or_default();
            return Ok(Err(format!("The design has errors. {first}")));
        }
    };
    let mut files = Vec::new();
    let site = load_site(directory)?;
    let brand = site.brand.map(|brand| brand.directory.join("images")).filter(|images| images.is_dir());
    for (base, address) in [(site.public_directory, String::new()), (brand, format!("{}/images/", BRAND_FILES.trim_start_matches('/')))] {
        let Some(base) = base else { continue };
        let found = descendants(&base)?.into_iter().filter(|file| file.is_file && is_shown(&file.name));
        files.extend(found.map(|file| (format!("{address}{}", relative(&base, &file.path)), file.path)));
    }
    Ok(Ok(Design { source, project, files }))
}

/// A branch of a repository, with the hash of each file.
struct Branch<'a> {
    client: &'a Client,
    repository: &'a str,
    commit: String,
    tree: String,
    files: HashMap<String, String>,
}

impl<'a> Branch<'a> {
    fn read(client: &'a Client, repository: &'a str, name: &str) -> Result<Self> {
        let found = client.find(&format!("/repos/{repository}/git/ref/heads/{name}"))?;
        let commit = text(&found.ok_or_else(|| failure(format!("{repository} has no branch \"{name}\".")))?["object"]["sha"])?;
        let tree = text(&client.get(&format!("/repos/{repository}/git/commits/{commit}"))?["tree"]["sha"])?;
        let all = client.get(&format!("/repos/{repository}/git/trees/{tree}?recursive=1"))?;
        if all["truncated"] == true {
            return Err(failure("The repository has too many files for 1sight."));
        }
        let files = all["tree"].as_array().into_iter().flatten().filter(|file| file["type"] == "blob");
        let files = files.filter_map(|file| Some((file["path"].as_str()?.into(), file["sha"].as_str()?.into()))).collect();
        Ok(Self { client, repository, commit, tree, files })
    }

    fn content(&self, path: &str) -> Result<Option<Vec<u8>>> {
        let Some(hash) = self.files.get(path) else { return Ok(None) };
        let blob = self.client.get(&format!("/repos/{}/git/blobs/{hash}", self.repository))?;
        let content: String = blob["content"].as_str().unwrap_or_default().split_whitespace().collect();
        BASE64_STANDARD.decode(content).map(Some).map_err(|_| failure(format!("{path} could not be read.")))
    }

    fn text(&self, path: &str) -> Result<Option<String>> {
        Ok(self.content(path)?.map(|content| String::from_utf8_lossy(&content).into_owned()))
    }
}

fn text(value: &Value) -> Result<String> {
    value.as_str().map(String::from).ok_or_else(|| failure("GitHub did not answer as it says."))
}

/// How git calls a file with this content.
fn hash_of(content: &[u8]) -> String {
    let mut whole = format!("blob {}\0", content.len()).into_bytes();
    whole.extend_from_slice(content);
    hex::encode(digest(&SHA1_FOR_LEGACY_USE_ONLY, &whole))
}

#[derive(Default)]
struct Changes {
    /// `None` deletes the file.
    files: IndexMap<String, Option<Vec<u8>>>,
    warnings: Vec<String>,
}

/// What a branch does not have yet, or has and is of nothing any more.
fn changes_for(design: &Design, place: &Place, settings: &ExportSettings, branch: &Branch<'_>) -> Result<Changes> {
    let to = &settings.to;
    // What the user wrote for the views changes what is exported.
    let mut written = HashMap::new();
    for path in branch.files.keys().filter(|path| path.ends_with(".code.ts")) {
        if let Some(name) = path.strip_prefix(&format!("{to}/")) {
            written.insert(name.to_owned(), branch.text(path)?.unwrap_or_default());
        }
    }
    let with_code: IndexSet<String> = views_with_code(&design.project, |file| written.get(file).cloned());
    let code = code_of(place.target, settings, &design.project, &design.source, &with_code).map_err(|error| failure(error.to_string()))?;

    let mut wanted: IndexMap<String, Vec<u8>> = IndexMap::new();
    for (name, path) in &design.files {
        let is_used =
            |text: &String| [format!("/{name}"), format!("/{}", encode_path(name).replace("%40", "@"))].iter().any(|address| text.contains(address.as_str()));
        if code.files.values().any(is_used) {
            wanted.insert(format!("{}/{name}", place.public), std::fs::read(path).map_err(|error| failure(error.to_string()))?);
        }
    }
    let mut changes = Changes { warnings: code.warnings, ..Changes::default() };
    if let Some(pages) = &settings.pages {
        let page = format!("{pages}/{PAGE}");
        let design = relative(&Path::new("/").join(pages), &Path::new("/").join(to));
        match page_after(branch.text(&page)?.as_deref(), &design, settings.render == Render::Server) {
            Ok(Some(text)) => drop(wanted.insert(page, text.into_bytes())),
            Ok(None) => {}
            Err(warning) => changes.warnings.push(warning),
        }
    }
    for path in branch.files.keys() {
        let Some(name) = path.strip_prefix(&format!("{to}/")).filter(|name| !code.files.contains_key(*name)) else { continue };
        let is_gone = match name.split('/').collect::<Vec<_>>()[..] {
            [_] => is_own(&branch.content(path)?.unwrap_or_default()),
            [folder, _] if is_view_name(folder) && !design.project.components.contains_key(folder) => is_of(&branch.content(path)?.unwrap_or_default(), folder),
            _ => false,
        };
        if is_gone {
            changes.files.insert(path.clone(), None);
        }
    }
    wanted.extend(code.files.into_iter().map(|(name, text)| (format!("{to}/{name}"), text.into_bytes())));
    changes
        .files
        .extend(wanted.into_iter().filter(|(path, content)| branch.files.get(path) != Some(&hash_of(content))).map(|(path, content)| (path, Some(content))));
    changes.files.sort_keys();
    Ok(changes)
}

/// A pull request.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Pull {
    pub url: String,
    pub number: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Published {
    /// `None` if the repository has the design as it is, and there was nothing to ask for.
    pub pull: Option<Pull>,
    /// How many files it wrote and deleted.
    pub written: usize,
    pub deleted: usize,
    pub is_new: bool,
}

/// Opens a pull request with what changed, or adds it to the last one if it is still open. Nothing is ever written over what others
/// did. `name` is the one of the branch, and `title` says what the change is.
pub fn publish(client: &Client, design: &Design, place: &Place, last: Option<&Pull>, name: &str, title: &str) -> Result<Published> {
    let settings = place.check().map_err(failure)?;
    let repository = &place.repository;
    let last = last.map(|pull| client.find(&format!("/repos/{repository}/pulls/{}", pull.number))).transpose()?.flatten();
    let last = last.filter(|pull| pull["state"] == "open" && pull["base"]["ref"] == place.branch);
    // One of a branch that is only of this design.
    let open = last.and_then(|pull| {
        let head = pull["head"]["ref"].as_str().filter(|head| head.starts_with(OURS) && is_branch(head))?.to_owned();
        Some((head, Pull { url: pull["html_url"].as_str()?.into(), number: pull["number"].as_u64()? }))
    });
    let branch = Branch::read(client, repository, open.as_ref().map_or(&place.branch, |(head, _)| head))?;
    let Changes { files, warnings } = changes_for(design, place, &settings, &branch)?;
    let deleted = files.values().filter(|content| content.is_none()).count();
    let (written, is_new) = (files.len() - deleted, open.is_none());
    if files.is_empty() {
        return Ok(Published { pull: open.map(|(_, pull)| pull), written, deleted, is_new: false });
    }

    let mut tree = Vec::new();
    for (path, content) in files {
        let mut file = json!({ "path": path, "mode": "100644", "type": "blob" });
        match content.map(String::from_utf8) {
            None => file["sha"] = Value::Null,
            Some(Ok(text)) => file["content"] = text.into(),
            Some(Err(error)) => {
                let content = BASE64_STANDARD.encode(error.as_bytes());
                file["sha"] =
                    client.send("POST", &format!("/repos/{repository}/git/blobs"), &json!({ "content": content, "encoding": "base64" }))?["sha"].take();
            }
        }
        tree.push(file);
    }
    let tree = client.send("POST", &format!("/repos/{repository}/git/trees"), &json!({ "base_tree": branch.tree, "tree": tree }))?;
    let commit = json!({ "message": title, "tree": tree["sha"], "parents": [branch.commit] });
    let commit = client.send("POST", &format!("/repos/{repository}/git/commits"), &commit)?;
    let pull = if let Some((head, pull)) = open {
        client.send("PATCH", &format!("/repos/{repository}/git/refs/heads/{head}"), &json!({ "sha": commit["sha"], "force": false }))?;
        pull
    } else {
        let head = free_branch(client, repository, name, &branch.commit)?;
        client.send("POST", &format!("/repos/{repository}/git/refs"), &json!({ "ref": format!("refs/heads/{head}"), "sha": commit["sha"] }))?;
        let pull = json!({ "title": title, "head": head, "base": place.branch, "body": describe(&settings, &warnings) });
        let pull = client.send("POST", &format!("/repos/{repository}/pulls"), &pull)?;
        Pull { url: text(&pull["html_url"])?, number: pull["number"].as_u64().unwrap_or_default() }
    };
    Ok(Published { pull: Some(pull), written, deleted, is_new })
}

/// The start of the branches of 1sight.
const OURS: &str = "1sight/";

/// The branch of one that was merged or closed can still be there, and it is not touched.
fn free_branch(client: &Client, repository: &str, name: &str, commit: &str) -> Result<String> {
    let short = commit.get(..7).unwrap_or(commit);
    let names = std::iter::once(format!("{OURS}{name}"))
        .chain((1..20).map(|number| format!("{OURS}{name}-{short}{}", if number > 1 { format!("-{number}") } else { String::new() })));
    for name in names {
        if client.find(&format!("/repos/{repository}/git/ref/heads/{name}"))?.is_none() {
            return Ok(name);
        }
    }
    Err(failure(format!("The repository has too many branches {OURS}{name}. Delete the old ones.")))
}

fn describe(settings: &ExportSettings, warnings: &[String]) -> String {
    let mut text = format!(
        "The code of a design made with [1sight](https://github.com/jgermade/1sight), in `{}`. It is written again with each change of the design, \
         so what is changed by hand in its files is lost, except in the ones that end in `.code.ts`.\n",
        settings.to
    );
    if !warnings.is_empty() {
        text.push_str("\n## To know\n\n");
        // Nobody is called by what a design says.
        warnings.iter().take(50).for_each(|warning| text.push_str(&format!("- {}\n", warning.replace('@', "@\u{200B}"))));
    }
    text
}

/// The name of a branch or an address for a design.
pub fn name_for(path: &str) -> String {
    let path = decode(path).unwrap_or_else(|| path.into());
    let name = crate::paths::slug(&path.replace("/apps/", "-"), 60);
    if name.is_empty() { "design".into() } else { name }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_only_in_directories_of_the_code() {
        assert!(is_inside("src/design") && is_inside("public"));
        for wrong in ["", "/src", "../src", "src/../..", ".github/workflows", "src/.git", "src//a", "a\\b", "src/"] {
            assert!(!is_inside(wrong), "{wrong}");
        }
    }

    #[test]
    fn knows_a_file_as_git_does() {
        assert_eq!(hash_of(b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
        assert_eq!((name_for("acme/apps/web"), name_for("")), ("acme-web".into(), "design".into()));
    }
}
