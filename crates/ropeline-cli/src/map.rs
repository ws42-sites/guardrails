//! `ropeline map`: index one folder into a database and describe the snapshot it made.

use ropeline_index::{RepoOptions, SourceError, guidepost_graph, index_repo, overview};
use serde_json::{Map, Value, json};
use std::path::Path;

/// Names the shape of the printed object, so a reader can refuse one it does not know.
pub const FORMAT: &str = "ropeline.map/1";

/// Indexes `folder` into `database` and returns the code map: where it came from, what was
/// read, the overview and, when asked, every node and edge. Source text is never included.
pub fn map(folder: &Path, database: &Path, graph: bool) -> Result<Value, SourceError> {
    let indexed = index_repo(folder, database, None, RepoOptions::default())?;
    let repository = indexed.repository.as_str();
    let mut summary = overview(database, repository, Some(indexed.snapshot))?;
    if let Some(fields) = summary.as_object_mut() {
        // Already said once at the top of the map.
        fields.remove("snapshot");
        fields.remove("revision");
    }
    let mut result = Map::new();
    result.insert("format".into(), json!(FORMAT));
    result.insert("repository".into(), json!(repository));
    result.insert("revision".into(), json!(indexed.revision));
    result.insert("snapshot".into(), json!(indexed.snapshot));
    result.insert(
        "index".into(),
        json!({
            "files": indexed.files,
            "symbols": indexed.symbols,
            "imports": indexed.imports,
            "possible_calls": indexed.possible_calls,
            "skipped_files": indexed.skipped_files,
            "parsed_files": indexed.parsed_files,
            "reused_files": indexed.reused_files,
        }),
    );
    result.insert("overview".into(), summary);
    if graph {
        let mut full = guidepost_graph(database, repository, indexed.snapshot)?;
        if let Some(fields) = full.as_object_mut() {
            fields.remove("repository");
            fields.remove("revision");
            fields.remove("snapshot");
        }
        result.insert("graph".into(), full);
    }
    Ok(Value::Object(result))
}
