//! What `onesight create` asks, and what it does with a project that is already there. `tests/server/create.test.ts` builds what it creates.
#![allow(clippy::unwrap_used)]

use std::fs;
use std::path::PathBuf;

use onesight_export::Target;
use onesight_server::create::{Asker, CreateError, Kind, Plan, Wanted, decide, find_design, package_manager};
use serde_json::{Value, json};

/// A directory of its own, which is deleted at the end.
struct Place(PathBuf);

impl Place {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("onesight-create-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&path).unwrap();
        Self(path.canonicalize().unwrap())
    }

    fn put(&self, file: &str, text: &str) {
        let path = self.0.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn read(&self, file: &str) -> String {
        fs::read_to_string(self.0.join(file)).unwrap()
    }

    /// With `answers`, somebody writes them.
    fn decide(&self, arguments: &str, answers: Option<&str>) -> (Result<Plan, String>, String) {
        let wanted = Wanted::read(arguments.split_whitespace().map(String::from)).unwrap();
        let (mut input, mut output) = (answers.unwrap_or_default().as_bytes(), Vec::new());
        let plan = decide(&wanted, &self.0, &mut Asker { input: &mut input, output: &mut output, is_quiet: answers.is_none() });
        (plan.map_err(message), String::from_utf8(output).unwrap())
    }
}

impl Drop for Place {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn message(error: CreateError) -> String {
    match error {
        CreateError::Refused(message) => message,
        CreateError::Io(error) => error.to_string(),
    }
}

#[test]
fn asks_what_is_not_said() {
    let place = Place::new();
    let (plan, output) = place.decide("", Some("My shop\n9\n2\nreact\nes!\nes, en es\n"));
    let plan = plan.unwrap();
    assert_eq!((plan.directory, plan.kind, plan.target), (place.0.join("my-shop"), Kind::Application, Target::React));
    assert_eq!(plan.languages, ["es", "en"]);
    assert!(output.contains("Write a number from 1 to 3.") && output.contains("\"es!\" is not the code of a language"), "{output}");

    let (plan, output) = place.decide("x --kind web --languages en", Some(""));
    assert_eq!((plan.unwrap().target, output.as_str()), (Target::Astro, ""));
    let (plan, _) = place.decide("x", None);
    assert_eq!(plan.unwrap().kind, Kind::Web);
    assert_eq!(place.decide("x --with vue", None).0.unwrap().kind, Kind::Application);
    assert_eq!(place.decide("x", Some("1\n")).0.unwrap_err(), "Nothing was created.");
    assert!(!place.0.join("x").exists());
}

#[test]
fn refuses_what_it_would_break() {
    let place = Place::new();
    place.put("full/notes.txt", "mine");
    place.put("bad/package.json", "{");
    fs::create_dir_all(place.0.join("empty/.git")).unwrap();
    let refused = |arguments: &str| place.decide(arguments, None).0.unwrap_err();
    assert!(refused("full").contains("There is already something"));
    assert!(refused("bad").contains("cannot be read"));
    assert!(refused("").contains("Give it a name"));
    assert!(refused("x --kind web --with vue").contains("made with astro"));
    assert!(place.decide("empty", None).0.is_ok());
    for wrong in ["a b", "--kind=page", "--with angular", "--languages ../x", "--port 1", "--kind"] {
        assert!(Wanted::read(wrong.split(' ').map(String::from)).is_err(), "{wrong}");
    }
}

#[test]
fn adds_a_design_to_a_project_that_is_there() {
    let place = Place::new();
    let package = "{\n    \"name\": \"old\",\n    \"scripts\": { \"design\": \"mine\" },\n    \"dependencies\": { \"vue\": \"^3\" }\n}";
    place.put("package.json", package);
    place.put("src/design/logo.ts", "mine");
    place.put(".mcp.json", "{\n  \"mcpServers\": { \"other\": { \"command\": \"x\" } }\n}\n");
    let (plan, output) = place.decide("", None);
    let plan = plan.unwrap();
    assert!(!plan.is_new() && plan.kind == Kind::Components && plan.target == Target::Vue && output.contains("This project uses Vue."));

    let created = plan.write(true).unwrap();
    assert_eq!((created.design, created.notes), (place.0.join("design"), Vec::new()));
    let changed: Value = serde_json::from_str(&place.read("package.json")).unwrap();
    // A script with that name is of the project.
    assert_eq!(changed["scripts"], json!({ "design": "mine" }));
    assert!(changed["devDependencies"]["1sight"].is_string());
    assert!(place.read("package.json").starts_with("{\n    \"name\"") && !place.read("package.json").ends_with('\n'));
    let servers: Value = serde_json::from_str(&place.read(".mcp.json")).unwrap();
    assert_eq!((&servers["mcpServers"]["other"]["command"], &servers["mcpServers"]["onesight"]["args"]), (&json!("x"), &json!(["1sight", "design"])));
    assert_eq!(place.read("src/design/logo.ts"), "mine");
    assert!(place.0.join("src/onesight/feature-card/feature-card.vue").exists() && !place.0.join("index.html").exists());

    assert!(place.decide("", None).0.unwrap_err().contains("already has a design, in \"design\""));
    assert_eq!(find_design(&place.0).unwrap(), place.0.join("design"));
    assert_eq!(find_design(&place.0.join("design")).unwrap().canonicalize().unwrap(), place.0.join("design"));
    place.put("other/onesight.json", "{}");
    assert!(message(find_design(&place.0).unwrap_err()).contains("npx 1sight other --editor"));
    assert!(message(find_design(&place.0.join("src")).unwrap_err()).contains("npx 1sight create"));
}

#[test]
fn leaves_the_files_of_the_project_alone_when_it_is_told() {
    let place = Place::new();
    place.put("package.json", "{ \"dependencies\": { \"react\": \"^19\" } }");
    place.decide("", None).0.unwrap().write(false).unwrap();
    assert_eq!(place.read("package.json"), "{ \"dependencies\": { \"react\": \"^19\" } }");
    assert!(!place.0.join(".mcp.json").exists() && place.0.join("design/onesight.json").exists());
}

#[test]
fn installs_with_what_the_project_uses() {
    let place = Place::new();
    assert_eq!(package_manager(&place.0, None), "npm");
    assert_eq!(package_manager(&place.0, Some("pnpm/10.1.0 npm/? node/v22")), "pnpm");
    place.put("yarn.lock", "");
    assert_eq!(package_manager(&place.0, Some("pnpm/10.1.0")), "yarn");
}
