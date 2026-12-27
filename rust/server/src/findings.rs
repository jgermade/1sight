use std::sync::LazyLock;

use indexmap::{IndexMap, IndexSet};
use onesight_core::tree::{NodePath, print_node_path};
use regex::Regex;
use serde::{Deserialize, Serialize};

/// What the check of a page found in one element.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Finding {
    pub rule: String,
    /// `violation` or `incomplete`.
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub impact: Option<String>,
    pub help: String,
    pub wcag: Vec<String>,
    /// The node of the document, or the closest one around the element.
    pub node: NodePath,
    /// Component that writes the element. None if it is static HTML of the example.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer: Option<String>,
    pub html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl Finding {
    fn is_sure(&self) -> bool {
        self.outcome == "violation"
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Problem {
    #[serde(flatten)]
    pub finding: Finding,
    /// The examples that have it.
    pub fixtures: IndexSet<String>,
}

/// Each problem once, however many examples and copies of the node have it. The sure ones go first.
pub fn problems_in(component: &str, results: Vec<(String, Vec<Finding>)>) -> Vec<Problem> {
    let mut problems = IndexMap::new();
    for (fixture, findings) in results {
        for finding in findings {
            // The same node of a component can be drawn in several ways.
            let html = (finding.writer.as_deref() != Some(component)).then(|| finding.html.clone());
            let key = (finding.outcome.clone(), finding.rule.clone(), finding.node.clone(), html);
            problems.entry(key).or_insert_with(|| Problem { finding, fixtures: IndexSet::new() }).fixtures.insert(fixture.clone());
        }
    }
    let mut list: Vec<Problem> = problems.into_values().collect();
    list.sort_by_key(|problem| !problem.finding.is_sure());
    list
}

/// One paragraph per problem.
pub fn describe_findings(component: &str, results: Vec<(String, Vec<Finding>)>, level: &str) -> Vec<String> {
    let fixtures = results.iter().map(|(fixture, _)| fixture.as_str()).collect::<Vec<_>>().join(", ");
    let checked = format!("Checked with WCAG 2.2 {level}: {fixtures}.");
    let list = problems_in(component, results);
    if list.is_empty() {
        return vec![format!("{checked} No problems found.")];
    }
    let (sure, others): (Vec<&Problem>, Vec<&Problem>) = list.iter().partition(|problem| problem.finding.is_sure());
    let counted = format!("{checked} {} to fix, {} to review by a person.", sure.len(), others.len());
    // Who asks can change its own first.
    let (own, of_others): (Vec<&Problem>, Vec<&Problem>) = sure.into_iter().partition(|problem| problem.finding.writer.as_deref() == Some(component));
    let sure = own.into_iter().chain(of_others).map(|problem| describe(component, problem));
    [counted].into_iter().chain(sure).chain(describe_doubts(component, &others)).collect()
}

/// What cannot be known without looking, all together for each reason: a text over a gradient, many times.
fn describe_doubts(component: &str, doubts: &[&Problem]) -> Vec<String> {
    let mut reasons: IndexMap<(&str, Option<&str>), Vec<&Problem>> = IndexMap::new();
    for problem in doubts {
        reasons.entry((&problem.finding.rule, problem.finding.message.as_deref())).or_default().push(problem);
    }
    let describe_reason = |problems: Vec<&Problem>| {
        if let [problem] = problems[..] {
            return describe(component, problem);
        }
        let Finding { rule, help, wcag, message, .. } = &problems[0].finding;
        let mut writers: IndexMap<&str, Vec<&Problem>> = IndexMap::new();
        for problem in &problems {
            writers.entry(problem.finding.writer.as_deref().unwrap_or_default()).or_default().push(problem);
        }
        let mut lines = vec![format!("To review by a person, {} elements: {help} [{rule}{}]", problems.len(), print_criteria(wcag))];
        for (writer, problems) in writers {
            let nodes: IndexSet<String> = problems.iter().map(|problem| print_node_path(&problem.finding.node)).collect();
            let nodes = nodes.into_iter().collect::<Vec<_>>().join(", ");
            lines.push(match writer {
                "" => format!("  in the slot content of the example: {}", problems.len()),
                _ if writer == component => format!("  nodes {nodes}"),
                _ => format!("  written by {writer}, in {nodes}: {}", problems.len()),
            });
        }
        lines.extend(message.iter().map(|message| format!("  {}", in_a_line(message))));
        lines.join("\n")
    };
    reasons.into_values().map(describe_reason).collect()
}

fn in_a_line(message: &str) -> String {
    static LINES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s*\n\s*").expect("the pattern is written here"));
    LINES.replace_all(message.trim(), " ").into_owned()
}

fn print_criteria(wcag: &[String]) -> String {
    if wcag.is_empty() { String::new() } else { format!(", WCAG {}", wcag.join(", ")) }
}

fn describe(component: &str, Problem { finding, fixtures }: &Problem) -> String {
    let Finding { impact, rule, help, wcag, node, writer, html, message, .. } = finding;
    let kind = match impact {
        _ if !finding.is_sure() => "To review by a person".into(),
        Some(impact) => format!("Problem ({impact})"),
        None => "Problem".into(),
    };
    let criteria = print_criteria(wcag);
    let place = match writer.as_deref() {
        Some(writer) if writer == component => String::new(),
        Some(writer) if !writer.is_empty() => format!(", written by {writer}: fix it there"),
        _ => ", in the slot content of the example".into(),
    };
    let examples = fixtures.iter().map(String::as_str).collect::<Vec<_>>().join(", ");
    let mut lines = vec![format!("{kind}: {help} [{rule}{criteria}]"), format!("  node {}{place}: {html}", print_node_path(node)), format!("  in: {examples}")];
    lines.extend(message.iter().map(|message| format!("  {}", in_a_line(message))));
    lines.join("\n")
}
