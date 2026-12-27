//! Places in a file that are easy to get wrong. What each function does is in `tests/server`.

use onesight_core::content::ListChange;
use onesight_server::yaml::{add_member, read, replace_item, replace_value};
use serde_json::{Value, json};

fn change(source: &str, key: &str, value: impl Into<Value>) -> String {
    let key: Vec<String> = key.split('.').map(String::from).collect();
    replace_value(source, &key, &value.into()).unwrap_or_else(|error| format!("error: {error}"))
}

fn change_list(source: &str, key: &str, item: ListChange) -> String {
    let key: Vec<String> = key.split('.').filter(|name| !name.is_empty()).map(String::from).collect();
    replace_item(source, &key, item).unwrap_or_else(|error| format!("error: {error}"))
}

#[test]
fn writes_where_there_was_nothing() {
    assert_eq!(change("- \n- b\n", "0", "a"), "- a\n- b\n");
    assert_eq!(change("a: # note\nb: 1\n", "b", 2), "a: # note\nb: 2\n");
    assert_eq!(change("a: \nb: 1\n", "a", "x"), "a: x\nb: 1\n");
    assert_eq!(change("- { a: , b: 1 }\n", "0.a", "x"), "- { a: x, b: 1 }\n");
}

#[test]
fn keeps_anchors_tags_and_comments() {
    assert_eq!(change("a: &one 'x' # note\nb: *one\n", "b", "y"), "error: \"b\" is not one value written in this file.");
    assert_eq!(change("a: &one 'x' # note\n", "a", "it's"), "a: &one 'it''s' # note\n");
    assert_eq!(change("a: !!str x # note\n", "a", "other"), "a: !!str other # note\n");
}

#[test]
fn keeps_what_is_after_a_block() {
    assert_eq!(change("- - |+\n    a\n\n  - b\n", "0.0", "c\n"), "- - |\n    c\n  - b\n");
    assert_eq!(change("a: |\n  x\n\n\nb: 1\n", "a", "y\n"), "a: |\n  y\n\n\nb: 1\n");
}

#[test]
fn quotes_what_other_readers_would_not_read_as_a_text() {
    for text in ["no", "12:30", "2026-01-01", "0x1F", "...", "---", "<<", "| x", ">", "@x", "a: b", "a #b"] {
        let changed = change("- [x, y]\n", "0.0", text);
        assert_eq!(changed, format!("- ['{text}', y]\n"));
        assert_eq!(read(&changed), Ok(json!([[text, "y"]])));
    }
}

#[test]
fn moves_items_with_the_line_breaks_of_the_file() {
    assert_eq!(change_list("- a\r\n- b", "", ListChange::Move { index: 0, to: 1 }), "- b\r\n- a");
    assert_eq!(change_list("- a\n- b", "", ListChange::Duplicate { index: 1 }), "- a\n- b\n- b");
    assert_eq!(
        change_list("- - 1\n  - - { a: 1 }\n  - \n- 2\n", "0", ListChange::Duplicate { index: 1 }),
        "- - 1\n  - - { a: 1 }\n  - - { a: 1 }\n  - \n- 2\n"
    );
}

#[test]
fn adds_a_member_at_the_end_of_its_map() {
    let add = |source: &str, key: &str, value: Value| {
        let key: Vec<String> = key.split('.').filter(|name| !name.is_empty()).map(String::from).collect();
        add_member(source, &key, "new", &value).unwrap_or_else(|error| format!("error: {error}"))
    };
    assert_eq!(add("", "", json!("a")), "new: a\n");
    assert_eq!(add("# Later\n", "", json!("no")), "# Later\nnew: 'no'\n");
    assert_eq!(add("a: 1\r\nb: 2", "", json!(["x"])), "a: 1\r\nb: 2\r\nnew:\r\n  - x\r\n");
    assert_eq!(add("a:\n  b: 1 # one\nc: 2\n", "a", json!("x")), "a:\n  b: 1 # one\n  new: x\nc: 2\n");
    assert_eq!(add("a: |\n  x\n", "", json!({ "b": null })), "a: |\n  x\nnew:\n  b:\n");
    assert_eq!(add("a: { b: 1 }\n", "a", json!("x")), "error: \"a\" does not have one member per line in this file.");
}

#[test]
fn stops_at_files_that_are_made_to_be_huge() {
    let mut bomb = String::from("a0: &a0 [x, x, x, x, x, x, x, x, x, x]\n");
    for level in 1..12 {
        let before = format!("*a{}", level - 1);
        bomb += &format!("a{level}: &a{level} [{}]\n", vec![before; 10].join(", "));
    }
    assert!(read(&bomb).is_err());
    assert!(read(&"[".repeat(100_000)).is_err());
    assert!(read(&format!("{}1{}", "[".repeat(300), "]".repeat(300))).is_err());
}
