//! `ropeline map` nesting cost: one small hostile file must not stall the structure pass.

use ropeline_engine::architecture::extract::extract_facts;
use ropeline_engine::relationships::references;
use std::time::{Duration, Instant};

/// A `describe` nested `depth` levels deep, about 18 bytes per level.
fn nested(depth: usize) -> String {
    format!(
        "{}{}\n",
        "describe('a',()=>{".repeat(depth),
        "});".repeat(depth)
    )
}

/// Each `Node::parent()` call walks down from the root, so asking per node made the pass
/// quadratic in depth (6 s at 1,000 levels in a release build). The margin here is wide on
/// purpose: this is a guard against the quadratic shape, not a benchmark.
#[test]
fn structure_facts_cost_stays_near_linear_in_nesting_depth() {
    let source = nested(1_500);
    let facts = serde_json::to_value(references(Some("typescript"), &source).expect("references"))
        .expect("facts");
    let started = Instant::now();
    let result = extract_facts("typescript", source.as_bytes(), &facts).expect("facts extract");
    let elapsed = started.elapsed();
    assert!(result.is_object());
    assert!(
        elapsed < Duration::from_secs(15),
        "structure facts took {elapsed:?} for 1,500 nested describes"
    );
}
