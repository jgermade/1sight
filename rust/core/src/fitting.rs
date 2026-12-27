//! The components of a project that can show some data, by the names and the types of what they
//! take. The editor asks with types, and the MCP server with the texts of a site.

use std::collections::{HashMap, HashSet};

use indexmap::{IndexMap, IndexSet};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::ast::{AttributeValue, ElementNode, Node};
use crate::operations::is_view;
use crate::parser::parse;
use crate::types::{Prop, Type, TypeTable, is_assignable, matches_type};

/// What each prop takes in a place where a component is: `title`, of `hero`.
type Use = IndexMap<String, (String, String)>;

/// A component, as it is written and what it takes.
#[derive(Clone, Debug, Deserialize)]
pub struct Shown {
    pub html: String,
    pub props: Vec<Prop>,
}

/// What a component takes, and how the others use it.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Taker {
    pub component: String,
    pub props: Vec<Prop>,
    /// The element that it is.
    pub root: Option<String>,
    /// One for each place where it is.
    pub uses: Vec<Use>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Fitting {
    pub component: String,
    /// What each prop takes: something in the data, or all of it if it is empty.
    pub given: IndexMap<String, String>,
    /// The props that need an `id` of their own.
    pub ids: Vec<String>,
    /// What the data has, and the component does not show.
    pub without: Vec<String>,
    /// The other props that it needs, which are not in the data. Only `lacking` finds these.
    pub missing: Vec<String>,
    /// Whether it is for each thing of the list.
    pub is_each: bool,
    /// Whether it already takes data like this in the project.
    pub is_used: bool,
    /// Whether it is a `<li>`.
    pub is_item: bool,
    /// Whether it only goes in a list or a table.
    pub is_piece: bool,
}

/// Something that a component could show.
pub trait Data: Sized {
    /// As the value of a prop.
    fn goes_in(&self, kind: &Type) -> bool;
    /// As a whole, in a prop with a type of the project: a card with its `user`, or a menu with its links.
    fn is_all_of(&self, kind: &Type) -> bool;
    fn is_flag(&self) -> bool;
    /// What it has, if it is an object, and whether it can be missing.
    fn members(&self) -> Vec<(String, bool, Self)>;
    /// One of its things, if it is a list.
    fn item(&self) -> Option<Self>;
}

/// Data of a type.
pub struct OfType<'a> {
    pub kind: Type,
    pub types: &'a TypeTable,
}

impl Data for OfType<'_> {
    fn goes_in(&self, kind: &Type) -> bool {
        is_assignable(&self.kind, kind)
    }

    fn is_all_of(&self, kind: &Type) -> bool {
        self.kind == *kind && is_of_project(kind, self.types)
    }

    fn is_flag(&self) -> bool {
        self.kind == Type::Boolean
    }

    fn members(&self) -> Vec<(String, bool, Self)> {
        let Type::Named { name } = &self.kind else { return Vec::new() };
        let members = self.types.get(name).into_iter().flatten();
        members.map(|(name, member)| (name.clone(), member.optional, Self { kind: member.kind.clone(), types: self.types })).collect()
    }

    fn item(&self) -> Option<Self> {
        if let Type::Array { of } = &self.kind { Some(Self { kind: (**of).clone(), types: self.types }) } else { None }
    }
}

/// The same text in each language, or in each thing of a list.
pub struct OfValues<'a> {
    pub values: Vec<&'a Value>,
    pub types: &'a TypeTable,
}

impl Data for OfValues<'_> {
    fn goes_in(&self, kind: &Type) -> bool {
        self.are_all(|value| matches_type(value, kind, self.types) && !shows_markup(value, kind, self.types))
    }

    fn is_all_of(&self, kind: &Type) -> bool {
        // An empty list is a list of anything.
        is_of_project(kind, self.types) && self.goes_in(kind) && !self.are_all(|value| value.as_array().is_some_and(Vec::is_empty))
    }

    fn is_flag(&self) -> bool {
        self.are_all(Value::is_boolean)
    }

    fn members(&self) -> Vec<(String, bool, Self)> {
        if !self.are_all(Value::is_object) {
            return Vec::new();
        }
        let names: IndexSet<&String> = self.values.iter().filter_map(|value| value.as_object()).flat_map(|object| object.keys()).collect();
        let member = |name: &String| {
            let values: Vec<&Value> = self.values.iter().filter_map(|value| value.get(name)).filter(|value| !value.is_null()).collect();
            (name.clone(), values.len() < self.values.len(), Self { values, types: self.types })
        };
        names.into_iter().map(member).collect()
    }

    fn item(&self) -> Option<Self> {
        let values: Vec<&Value> = self.are_all(Value::is_array).then(|| self.values.iter().filter_map(|value| value.as_array()).flatten().collect())?;
        (!values.is_empty()).then_some(Self { values, types: self.types })
    }
}

impl OfValues<'_> {
    fn are_all(&self, is_so: impl Fn(&Value) -> bool) -> bool {
        !self.values.is_empty() && self.values.iter().all(|value| is_so(value))
    }
}

/// Markup is only seen as such in what says so: in a string, the tags would be read. The value is of the type.
fn shows_markup(value: &Value, kind: &Type, types: &TypeTable) -> bool {
    match (kind, value) {
        (Type::String, Value::String(text)) => has_markup(text),
        (Type::Array { of }, Value::Array(items)) => items.iter().any(|item| shows_markup(item, of, types)),
        (Type::Named { name }, Value::Object(object)) => {
            let members = types.get(name).into_iter().flatten();
            members.filter_map(|(key, member)| Some((object.get(key)?, member))).any(|(value, member)| shows_markup(value, &member.kind, types))
        }
        _ => false,
    }
}

fn has_markup(text: &str) -> bool {
    text.as_bytes().windows(2).any(|pair| pair[0] == b'<' && pair[1].is_ascii_alphabetic())
}

fn is_of_project(kind: &Type, types: &TypeTable) -> bool {
    match kind {
        Type::Named { name } => types.contains_key(name),
        Type::Array { of } => matches!(&**of, Type::Named { name } if types.contains_key(name)),
        _ => false,
    }
}

/// Names for the same thing.
const SAME: [&[&str]; 2] = [&["href", "url", "link"], &["src", "image", "img", "photo", "picture"]];

fn plain(name: &str) -> String {
    name.chars().filter(char::is_ascii_alphanumeric).map(|c| c.to_ascii_lowercase()).collect()
}

fn is_same(a: &str, b: &str) -> bool {
    let (a, b) = (plain(a), plain(b));
    a == b || SAME.iter().any(|names| names.contains(&&*a) && names.contains(&&*b))
}

fn is_id(name: &str) -> bool {
    name == "id" || name.ends_with("_id") || name.strip_suffix("Id").is_some_and(|start| start.ends_with(|c: char| c.is_ascii_lowercase()))
}

/// It is not a loss that they are not shown.
fn is_unseen(name: &str) -> bool {
    ["id", "slug", "key", "code"].iter().any(|unseen| unseen.eq_ignore_ascii_case(name))
}

/// What only goes in a table or a list of its kind.
const ROWS: [&str; 6] = ["tr", "td", "th", "option", "dt", "dd"];

struct Fit {
    given: IndexMap<String, String>,
    ids: Vec<String>,
    without: Vec<String>,
}

/// How some data goes in a component.
fn fit(data: &impl Data, props: &[Prop], is_repeated: bool) -> Option<Fit> {
    let is_required = |prop: &&Prop| !prop.optional && prop.default.is_none();
    let (ids, others): (Vec<&Prop>, Vec<&Prop>) = props.iter().filter(is_required).partition(|prop| is_id(&prop.name) && prop.kind == Type::String);

    if let Some(whole) = props.iter().find(|prop| data.is_all_of(&prop.kind))
        && others.iter().all(|prop| prop.name == whole.name)
        && (ids.is_empty() || !is_repeated)
    {
        let ids = ids.into_iter().map(|prop| prop.name.clone()).collect();
        return Some(Fit { given: IndexMap::from([(whole.name.clone(), String::new())]), ids, without: Vec::new() });
    }

    let members = data.members();
    let mut given: IndexMap<String, String> = IndexMap::new();
    for prop in props {
        let is_free = |(name, optional, member): &&(String, bool, _)| {
            !given.values().any(|taken| taken == name) && !(*optional && is_required(&prop)) && Data::goes_in(member, &prop.kind)
        };
        let free: Vec<&String> = members.iter().filter(is_free).map(|(name, ..)| name).collect();
        // The same name first: a thing can have an `url` and a `link`.
        let found = free.iter().find(|name| plain(name) == plain(&prop.name)).or_else(|| free.iter().find(|name| is_same(name, &prop.name)));
        if let Some(found) = found {
            given.insert(prop.name.clone(), (*found).clone());
        }
    }
    let ids: Vec<String> = ids.into_iter().filter(|prop| !given.contains_key(&prop.name)).map(|prop| prop.name.clone()).collect();
    if others.iter().any(|prop| !given.contains_key(&prop.name)) || (is_repeated && !ids.is_empty()) {
        return None;
    }
    let is_taken = |name: &String| given.values().any(|taken| taken == name);
    let texts = members.iter().filter(|(name, _, member)| is_taken(name) && !is_unseen(name) && !is_id(name) && !member.is_flag());
    // One text alone goes anywhere.
    if texts.count() < 2 {
        return None;
    }
    let without = members.iter().map(|(name, ..)| name).filter(|name| !is_unseen(name) && !is_taken(name)).cloned().collect();
    Some(Fit { given, ids, without })
}

/// The names of the types say less, as each part of the texts of a site has its own.
fn is_used(uses: &[Use], given: &IndexMap<String, String>) -> bool {
    uses.iter().any(|taken| {
        let holders: HashSet<Option<&String>> = given.keys().map(|prop| taken.get(prop).map(|(holder, _)| holder)).collect();
        holders.len() == 1 && given.iter().all(|(prop, member)| taken.get(prop).is_some_and(|(_, own)| member.is_empty() || own == member))
    })
}

/// The components that can show some data, or each thing of a list: first the ones that already do, and the ones that show more of it.
pub fn fittings(takers: &[Taker], data: &impl Data, is_repeated: bool) -> Vec<Fitting> {
    let item = data.item();
    let fitting = |taker: &Taker| {
        let is_row = taker.root.as_deref().is_some_and(|root| ROWS.contains(&root));
        // A row or an option is not in a list like this one.
        let each = || item.as_ref().filter(|_| !is_row).and_then(|item| fit(item, &taker.props, true));
        let (Fit { given, ids, without }, is_each) = fit(data, &taker.props, is_repeated).map(|fit| (fit, false)).or_else(|| Some((each()?, true)))?;
        let (is_used, is_item) = (is_used(&taker.uses, &given), taker.root.as_deref() == Some("li"));
        Some(Fitting { component: taker.component.clone(), given, ids, without, missing: Vec::new(), is_each, is_used, is_item, is_piece: is_row || is_item })
    };
    let mut found: Vec<Fitting> = takers.iter().filter_map(fitting).collect();
    found.sort_by_key(|one| (!one.is_used, one.without.len(), usize::MAX - one.given.len()));
    found
}

/// The components that take some data as a whole, but need something else.
pub fn lacking(takers: &[Taker], data: &impl Data) -> Vec<Fitting> {
    let fitting = |taker: &Taker| {
        let whole = taker.props.iter().find(|prop| data.is_all_of(&prop.kind))?;
        let is_needed = |prop: &&Prop| !prop.optional && prop.default.is_none() && prop.name != whole.name;
        let missing: Vec<String> = taker.props.iter().filter(is_needed).map(|prop| prop.name.clone()).collect();
        let given = IndexMap::from([(whole.name.clone(), String::new())]);
        let is_used = is_used(&taker.uses, &given);
        let is_item = taker.root.as_deref() == Some("li");
        let is_piece = is_item || taker.root.as_deref().is_some_and(|root| ROWS.contains(&root));
        (!missing.is_empty()).then(|| Fitting {
            component: taker.component.clone(),
            given,
            ids: Vec::new(),
            without: Vec::new(),
            missing,
            is_each: false,
            is_used,
            is_item,
            is_piece,
        })
    };
    let mut found: Vec<Fitting> = takers.iter().filter_map(fitting).collect();
    found.sort_by_key(|one| (!one.is_used, one.missing.len()));
    found
}

/// What each component takes, but the views, that nothing contains, and the ones that `inside` is in.
pub fn takers(components: &IndexMap<String, Shown>, inside: Option<&str>) -> Vec<Taker> {
    let mut uses: HashMap<String, Vec<Use>> = HashMap::new();
    let mut contains: HashMap<&str, HashSet<String>> = HashMap::new();
    let mut roots: HashMap<&str, String> = HashMap::new();
    for (name, Shown { html, .. }) in components {
        let nodes = parse(html).unwrap_or_default();
        let template = nodes.iter().find_map(Node::as_element);
        if let Some(root) = template.and_then(|template| template.children.iter().find_map(Node::as_element)) {
            roots.insert(name, root.name.clone());
        }
        let mut visit = |element: &ElementNode| {
            if !components.contains_key(&element.name) {
                return;
            }
            contains.entry(name).or_default().insert(element.name.clone());
            let taken = element.attributes.iter().filter_map(|attribute| {
                let AttributeValue::Expression { condition } = &attribute.value else { return None };
                let (member, holder) = condition.path.split_last()?;
                Some((attribute.name.clone(), (holder.join("."), member.clone())))
            });
            uses.entry(element.name.clone()).or_default().push(taken.collect());
        };
        if let Some(template) = template {
            walk(template, &mut visit);
        }
    }
    let reaches = |from: &str| {
        let (mut seen, mut next) = (HashSet::new(), vec![from]);
        while let Some(name) = next.pop() {
            if Some(name) == inside {
                return true;
            }
            if seen.insert(name) {
                next.extend(contains.get(name).into_iter().flatten().map(String::as_str));
            }
        }
        false
    };
    let able = components.iter().filter(|(name, shown)| !is_view(&shown.html) && !reaches(name));
    let taker = |(name, shown): (&String, &Shown)| Taker {
        component: name.clone(),
        props: shown.props.clone(),
        root: roots.get(name.as_str()).cloned(),
        uses: uses.get(name).cloned().unwrap_or_default(),
    };
    able.map(taker).collect()
}

fn walk(element: &ElementNode, visit: &mut impl FnMut(&ElementNode)) {
    visit(element);
    for child in element.children.iter().filter_map(Node::as_element) {
        walk(child, visit);
    }
}
