//! Native Subnext host. AIRI supplies explicit facts, and Subnext owns their graph and container.
//!
//! Call stack:
//! Eventa service -> native command -> Dcr -> verified .context container

use std::collections::{HashMap, HashSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use dcr::json::{Json, parse};
use dcr::{Dcr, Kind, Status};

const BUDGET: usize = 1024;

fn field<'a>(value: &'a Json, key: &str) -> Result<&'a str, String> {
    value
        .get(key)
        .and_then(Json::as_str)
        .ok_or_else(|| format!("Missing {key}."))
}

fn open(path: &Path) -> Result<Dcr, String> {
    if path.exists() {
        Dcr::open_context(path, BUDGET).map_err(|error| error.to_string())
    } else {
        Ok(Dcr::new(BUDGET))
    }
}

fn document_id(id: &str, text: &str) -> String {
    format!("memory-{id}-{}", dcr::sha256(text.as_bytes()).to_hex())
}

/// Reconciles a complete scope snapshot. Corrections append evidence and supersede the keyed claim.
/// Forgetting rebuilds a verified container and removes the old bytes before returning success.
fn synchronize(path: &Path, input: &Json) -> Result<Json, String> {
    let sources = input
        .get("sources")
        .and_then(Json::as_array)
        .ok_or("Missing sources.")?;
    let mut runtime = open(path)?;
    let mut desired = HashMap::new();
    for source in sources {
        let id = field(source, "id")?;
        let text = field(source, "text")?;
        let summary = field(source, "summary")?;
        if desired
            .insert(id.to_string(), format!("{summary}\n{text}"))
            .is_some()
        {
            return Err("Duplicate source id.".into());
        }
    }
    let removed: Vec<String> = runtime
        .raw
        .documents()
        .iter()
        .filter(|document| {
            document
                .source
                .as_deref()
                .is_some_and(|id| !desired.contains_key(id))
        })
        .map(|document| document.id.clone())
        .collect();
    let mut changed = false;
    if !removed.is_empty() {
        let replacement = path.with_extension("replacement");
        let retired = path.with_extension("retired");
        if replacement.exists() || retired.exists() {
            return Err("An interrupted removal needs recovery before memory can change.".into());
        }
        let report = dcr::ledger::remove_and_verify(&runtime, &removed, path, Some(&replacement))?;
        if !report.verified() {
            return Err("Subnext could not verify memory removal.".into());
        }
        std::fs::rename(path, &retired).map_err(|error| error.to_string())?;
        if let Err(error) = std::fs::rename(&replacement, path) {
            std::fs::rename(&retired, path).map_err(|restore| restore.to_string())?;
            return Err(error.to_string());
        }
        std::fs::remove_dir_all(&retired).map_err(|error| error.to_string())?;
        runtime = open(path)?;
        changed = true;
    }
    let existing: HashSet<String> = runtime
        .raw
        .documents()
        .iter()
        .map(|document| document.id.clone())
        .collect();
    // Stable source order keeps simultaneous imports deterministic across hosts.
    let mut ordered: Vec<_> = desired.iter().collect();
    ordered.sort_by(|a, b| a.0.cmp(b.0));
    for (id, text) in ordered {
        let doc_id = document_id(id, text);
        let current = runtime.graph.by_key(&format!("airi-memory:{id}"), true);
        if current.last().is_some_and(|&index| {
            runtime.graph.node(index).value == *text
                && runtime.graph.node(index).status != Status::Superseded
        }) {
            continue;
        }
        let spans: Vec<String> = if existing.contains(&doc_id) {
            runtime
                .raw
                .spans_for(&doc_id)
                .iter()
                .map(|span| span.id.clone())
                .collect()
        } else {
            let indexed = runtime
                .ingest_with_source(text, Some(&doc_id), Some(id.clone()))
                .map_err(|error| error.to_string())?;
            indexed
                .spans
                .iter()
                .map(|&index| runtime.raw.span(index).id.clone())
                .collect()
        };
        runtime
            .commit_fact(
                text,
                Some(&format!("airi-memory:{id}")),
                &spans,
                &[],
                1.0,
                Kind::Claim,
            )
            .map_err(|error| error.to_string())?;
        changed = true;
    }
    if changed || !path.exists() {
        runtime
            .save_context(path, None)
            .map_err(|error| error.to_string())?;
        // NOTICE:
        // Readers reopen the container before semantic retrieval. Restored immutable node revisions change its graph snapshot.
        // Refreshing the pre-checkpoint graph makes the next reader reject the index as stale after a correction.
        // Source: Subnext 89d4fc3 src/semantic.rs snapshot and src/context_store.rs restoration.
        // Remove when upstream guarantees identical semantic snapshots across save and reopen.
        dcr::semantic::refresh(&open(path)?, path)?;
    }
    Ok(stats(&runtime))
}

fn stats(runtime: &Dcr) -> Json {
    Json::obj(vec![
        ("version", Json::str(dcr::VERSION)),
        ("documents", Json::num(runtime.raw.documents().len() as f64)),
        ("nodes", Json::num(runtime.graph.nodes().len() as f64)),
        (
            "superseded",
            Json::num(
                runtime
                    .graph
                    .nodes()
                    .iter()
                    .filter(|node| node.status == Status::Superseded)
                    .count() as f64,
            ),
        ),
    ])
}

/// Plans through the real runtime and returns the exact spans that support each admitted node.
/// Older source revisions stay auditable, but cannot become current evidence.
fn recall(path: &Path, input: &Json) -> Result<Json, String> {
    if !path.exists() {
        return Ok(Json::Arr(Vec::new()));
    }
    let mut runtime = open(path)?;
    let query = field(input, "query")?;
    let tokens = input
        .get("budgetTokens")
        .and_then(Json::as_usize)
        .ok_or("Missing token budget.")?;
    let bytes = input
        .get("budgetBytes")
        .and_then(Json::as_usize)
        .ok_or("Missing byte budget.")?;
    if !(1..=4096).contains(&tokens) || !(512..=65536).contains(&bytes) {
        return Err("Memory budget is outside its limits.".into());
    }
    runtime.set_budget(tokens);
    let plan = dcr::semantic::plan(&mut runtime, path, query, Some(bytes))?;
    let mut hits = Vec::new();
    let mut used = 2;
    let mut used_tokens = 0;
    for admission in plan.entries {
        let node = runtime.graph.node(admission.node);
        if node.status == Status::Superseded || node.status == Status::Stale {
            continue;
        }
        let mut provenance = Vec::new();
        let mut ids = HashSet::new();
        for span_id in &node.source_spans {
            let Some(span) = runtime.raw.span_by_id(span_id) else {
                continue;
            };
            let Some(document) = runtime
                .raw
                .documents()
                .iter()
                .find(|document| document.id == span.doc_id)
            else {
                continue;
            };
            let Some(id) = &document.source else { continue };
            let current = runtime.graph.by_key(&format!("airi-memory:{id}"), true);
            // NOTICE:
            // Container checkpoints can restore earlier immutable versions into the live-key index.
            // Accept evidence only from the newest keyed claim, ordered by Subnext's logical timestamp.
            // Source: dcr runtime.rs open_context and graph.rs by_key at the pinned upstream revision.
            // Remove this restriction when upstream restores only the current node version per logical id.
            if !current
                .last()
                .is_some_and(|&index| runtime.graph.node(index).source_spans.contains(span_id))
            {
                continue;
            }
            ids.insert(id.clone());
            provenance.push(Json::obj(vec![
                ("spanId", Json::str(span_id)),
                ("documentId", Json::str(&span.doc_id)),
                ("memoryId", Json::str(id)),
                ("start", Json::num(span.start as f64)),
                ("end", Json::num(span.end as f64)),
                ("text", Json::str(runtime.raw.text_of(span_id))),
            ]));
        }
        if provenance.is_empty() {
            continue;
        }
        let mut ids: Vec<String> = ids.into_iter().collect();
        ids.sort();
        let hit = Json::obj(vec![
            ("id", Json::str(&ids[0])),
            ("memoryIds", Json::Arr(ids.iter().map(Json::str).collect())),
            ("nodeId", Json::str(&admission.node_id)),
            ("text", Json::str(&admission.rendered)),
            ("score", Json::num(admission.utility as f64)),
            ("provenance", Json::Arr(provenance)),
        ]);
        let serialized = hit.to_json_string();
        let cost = serialized.len() + 1;
        let token_cost = runtime.ladder.estimator.count(&serialized);
        if used + cost <= bytes && used_tokens + token_cost <= tokens && hits.len() < 8 {
            used += cost;
            used_tokens += token_cost;
            hits.push(hit);
        }
    }
    Ok(Json::Arr(hits))
}

fn run() -> Result<Json, String> {
    let mut arguments = std::env::args().skip(1);
    let command = arguments.next().ok_or("Missing command.")?;
    let path = PathBuf::from(arguments.next().ok_or("Missing store path.")?);
    let mut text = String::new();
    io::stdin()
        .take(16 * 1024 * 1024 + 1)
        .read_to_string(&mut text)
        .map_err(|error| error.to_string())?;
    if text.len() > 16 * 1024 * 1024 {
        return Err("Memory input exceeds its byte budget.".into());
    }
    let input = parse(&text).map_err(|error| error.to_string())?;
    match command.as_str() {
        "synchronize" => synchronize(&path, &input),
        "recall" => recall(&path, &input),
        "explain" => {
            let mut runtime = open(&path)?;
            let explanation = runtime
                .explain(field(&input, "nodeId")?)
                .map_err(|error| error.to_string())?;
            Ok(Json::str(explanation))
        }
        "semantic-index" => {
            let runtime = open(&path)?;
            let model = PathBuf::from(field(&input, "model")?);
            let (_, passages) = dcr::semantic::build(&runtime, &path, &model)?;
            Ok(Json::num(passages as f64))
        }
        "status" => Ok(stats(&open(&path)?)),
        _ => Err("Unknown memory command.".into()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(result) => {
            println!("{}", result.to_json_string());
            ExitCode::SUCCESS
        }
        Err(error) => {
            // The service returns a generic error to clients. Native details stay on its private stderr.
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "airi-subnext-test-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
        fn store(&self) -> PathBuf {
            self.0.join("memory.context")
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn snapshot(body: Option<&str>) -> Json {
        Json::obj(vec![(
            "sources",
            Json::Arr(
                body.into_iter()
                    .map(|body| {
                        Json::obj(vec![
                            ("id", Json::str("drink")),
                            ("summary", Json::str("Favorite drink")),
                            ("text", Json::str(body)),
                        ])
                    })
                    .collect(),
            ),
        )])
    }

    fn query(path: &Path) -> Json {
        recall(
            path,
            &Json::obj(vec![
                ("query", Json::str("favorite drink")),
                ("budgetTokens", Json::num(1024)),
                ("budgetBytes", Json::num(8192)),
            ]),
        )
        .unwrap()
    }

    #[test]
    fn uses_the_real_graph_and_preserves_sources_across_restarts() {
        let fixture = Fixture::new();
        let path = fixture.store();
        let result = synchronize(&path, &snapshot(Some("The favorite drink is tea."))).unwrap();
        assert!(result.get("nodes").and_then(Json::as_usize).unwrap() > 0);
        let first = query(&path);
        assert!(!first.as_array().unwrap().is_empty());
        assert!(first.to_json_string().contains("tea"));
        let before = dcr::ContextStore::open(&path).unwrap().generation();
        synchronize(&path, &snapshot(Some("The favorite drink is tea."))).unwrap();
        assert_eq!(dcr::ContextStore::open(&path).unwrap().generation(), before);
        assert!(query(&path).to_json_string().contains("spanId"));
    }

    #[test]
    fn corrections_supersede_without_serving_old_evidence_and_can_be_reverted() {
        let fixture = Fixture::new();
        let path = fixture.store();
        synchronize(&path, &snapshot(Some("The favorite drink is tea."))).unwrap();
        let result = synchronize(&path, &snapshot(Some("The favorite drink is coffee."))).unwrap();
        assert!(result.get("superseded").and_then(Json::as_usize).unwrap() > 0);
        let current = query(&path).to_json_string();
        assert!(current.contains("coffee"));
        assert!(!current.contains("drink is tea"), "{current}");
        assert_eq!(open(&path).unwrap().raw.documents().len(), 2);
        synchronize(&path, &snapshot(Some("The favorite drink is tea."))).unwrap();
        let reverted = query(&path).to_json_string();
        assert!(reverted.contains("drink is tea"));
        assert!(!reverted.contains("coffee"));
    }

    #[test]
    fn forgetting_removes_current_and_historical_source_bytes() {
        let fixture = Fixture::new();
        let path = fixture.store();
        synchronize(&path, &snapshot(Some("The favorite drink is tea."))).unwrap();
        synchronize(&path, &snapshot(Some("The favorite drink is coffee."))).unwrap();
        synchronize(&path, &snapshot(None)).unwrap();
        assert!(open(&path).unwrap().raw.documents().is_empty());
        assert!(query(&path).as_array().unwrap().is_empty());
        for file in dcr::ledger::files_under(&fixture.0) {
            let text = std::fs::read_to_string(file).unwrap();
            assert!(!text.contains("drink is tea"));
            assert!(!text.contains("drink is coffee"));
        }
    }
}
