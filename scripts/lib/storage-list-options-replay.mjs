/**
 * Shared request corpus for the KV_LIST / R2_LIST management channel.
 *
 * The same fixture drives the production plane validators (through the HTTP
 * route tests) and the pinned Cell executors (through an injected Rust
 * integration test). Keeping one file with both expectations prevents the two
 * sides from independently passing contradictory tests.
 */

export const STORAGE_LIST_FIXTURE = 'contract/fixtures/storage-list-options.v1.json'
export const STORAGE_LIST_CELL_TEST = 'contract_storage_list_options_replay.rs'
export const STORAGE_LIST_CELL_TEST_NAME = 'contract_storage_list_options_replay'

const ALLOWED_OPTIONS = {
  kv: new Set(['prefix', 'cursor', 'limit']),
  r2: new Set(['prefix', 'cursor', 'limit', 'delimiter']),
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate the fixture's own shape and the agreement between its management
 * and Cell columns. Returns human-readable problems; an empty list is valid.
 * @param {unknown} fixture
 * @returns {string[]}
 */
export function validateStorageListFixture(fixture) {
  const problems = []
  if (!isRecord(fixture)) return ['fixture must be a JSON object']
  if (fixture.schemaVersion !== 1) problems.push('schemaVersion must be 1')
  if (fixture.id !== 'storage-list-options-v1') {
    problems.push('id must be storage-list-options-v1')
  }
  const scopes = isRecord(fixture.scopes) ? fixture.scopes : null
  if (!scopes) problems.push('scopes must be an object')
  for (const [operation, field] of [
    ['kv', 'namespaceId'],
    ['r2', 'bucketId'],
  ]) {
    const scope = scopes?.[operation]
    if (
      !isRecord(scope) ||
      typeof scope.tenantId !== 'string' ||
      typeof scope[field] !== 'string'
    ) {
      problems.push(`scopes.${operation} must provide string tenantId and ${field}`)
    }
  }
  const seenIds = new Set()
  for (const operation of ['kv', 'r2']) {
    const cases = fixture[operation]
    if (!Array.isArray(cases) || cases.length === 0) {
      problems.push(`${operation} must contain at least one case`)
      continue
    }
    for (const [index, entry] of cases.entries()) {
      const label = `${operation}[${index}]`
      if (!isRecord(entry)) {
        problems.push(`${label} must be an object`)
        continue
      }
      const id = typeof entry.id === 'string' ? entry.id : ''
      if (!id) problems.push(`${label} missing id`)
      else if (seenIds.has(id)) problems.push(`${operation} duplicate id ${id}`)
      else seenIds.add(id)
      if (!isRecord(entry.payload)) {
        problems.push(`${label} payload must be an object`)
      } else {
        for (const key of Object.keys(entry.payload)) {
          if (!ALLOWED_OPTIONS[operation].has(key)) {
            problems.push(`${label} unexpected payload option ${key}`)
          }
        }
      }
      if (entry.management !== 'accept' && entry.management !== 'reject') {
        problems.push(`${label} management must be accept or reject`)
      }
      const cell = isRecord(entry.cell) ? entry.cell : null
      if (!cell || (cell.status !== 'DONE' && cell.status !== 'FAILED')) {
        problems.push(`${label} cell.status must be DONE or FAILED`)
        continue
      }
      if (entry.management === 'accept' && cell.status !== 'DONE') {
        problems.push(`${label} accepts in management but fails in the Cell`)
      }
      if (entry.management === 'reject' && cell.status !== 'FAILED') {
        problems.push(`${label} rejects in management but succeeds in the Cell`)
      }
      if (cell.status === 'FAILED' && (typeof cell.error !== 'string' || !cell.error)) {
        problems.push(`${label} failed Cell case must name an error`)
      }
      if (cell.status === 'DONE' && cell.error !== undefined) {
        problems.push(`${label} successful Cell case must not name an error`)
      }
    }
  }
  return problems
}

/** Source for an integration test replayed inside the pinned Cell checkout. */
export function storageListCellReplaySource() {
  return `use cell_controller::execset::{CellOp, CellOpAck};
use cell_controller::kvops::KvOpsExecutor;
use cell_controller::r2ops::R2OpsExecutor;
use of_provider::kv::MemoryKvProvider;
use of_provider::r2::MemoryR2Provider;
use serde_json::{json, Value};
use std::sync::Arc;

fn with_scope(scope: &Value, payload: &Value) -> Value {
    let mut merged = scope.as_object().expect("scope object").clone();
    for (key, value) in payload.as_object().expect("payload object") {
        merged.insert(key.clone(), value.clone());
    }
    Value::Object(merged)
}

fn cell_op(kind: &str, resource_key: &str, payload: Value, id: &str) -> CellOp {
    CellOp {
        id: id.to_owned(),
        seq: 1,
        kind: kind.to_owned(),
        worker_id: String::new(),
        resource_key: resource_key.to_owned(),
        payload,
        tenant_id: None,
        expires_at: None,
    }
}

fn assert_ack(case: &Value, ack: CellOpAck) {
    let id = case["id"].as_str().expect("case id");
    let expected_status = case["cell"]["status"].as_str().expect("cell status");
    assert_eq!(ack.status, expected_status, "case {id}: {ack:?}");
    if expected_status == "DONE" {
        assert_eq!(ack.error, None, "case {id}: {ack:?}");
        assert!(ack.result.is_some(), "case {id}: {ack:?}");
    } else {
        let expected_error = case["cell"]["error"].as_str().expect("cell error");
        assert_eq!(
            ack.error.as_deref(),
            Some(expected_error),
            "case {id}: {ack:?}"
        );
        assert!(ack.result.is_none(), "case {id}: {ack:?}");
    }
}

fn b64(value: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(value)
}

#[tokio::test]
async fn shared_storage_list_options_match_cell_executors() {
    let path = std::env::var("OPENFLARE_STORAGE_LIST_FIXTURE")
        .expect("OPENFLARE_STORAGE_LIST_FIXTURE must point at the shared fixture");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("fixture readable"))
            .expect("fixture JSON");
    assert_eq!(fixture["schemaVersion"], json!(1));
    assert_eq!(fixture["id"], json!("storage-list-options-v1"));

    let kv_scope = &fixture["scopes"]["kv"];
    let kv_namespace = kv_scope["namespaceId"].as_str().expect("kv namespaceId");
    let kv_executor = KvOpsExecutor::new(Arc::new(MemoryKvProvider::new()));
    for case in fixture["kv"].as_array().expect("kv cases") {
        let id = case["id"].as_str().expect("case id");
        let payload = with_scope(kv_scope, &case["payload"]);
        let op = cell_op("KV_LIST", kv_namespace, payload, id);
        let ack = kv_executor.execute(&op).await;
        assert_ack(case, ack);
    }

    let r2_scope = &fixture["scopes"]["r2"];
    let r2_bucket = r2_scope["bucketId"].as_str().expect("r2 bucketId");
    let r2_executor = R2OpsExecutor::new(Arc::new(MemoryR2Provider::new()));
    for case in fixture["r2"].as_array().expect("r2 cases") {
        let id = case["id"].as_str().expect("case id");
        let payload = with_scope(r2_scope, &case["payload"]);
        let op = cell_op("R2_LIST", r2_bucket, payload, id);
        let ack = r2_executor.execute(&op).await;
        assert_ack(case, ack);
    }
}

#[tokio::test]
async fn returned_management_cursors_roundtrip_in_cell_executors() {
    let path = std::env::var("OPENFLARE_STORAGE_LIST_FIXTURE")
        .expect("OPENFLARE_STORAGE_LIST_FIXTURE must point at the shared fixture");
    let fixture: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("fixture readable"))
            .expect("fixture JSON");
    let kv_scope = &fixture["scopes"]["kv"];
    let kv_namespace = kv_scope["namespaceId"].as_str().expect("kv namespaceId");
    let kv_executor = KvOpsExecutor::new(Arc::new(MemoryKvProvider::new()));
    let long_kv_key = "a".repeat(512);
    for key in [long_kv_key.as_str(), "b"] {
        let op = cell_op(
            "KV_PUT",
            kv_namespace,
            with_scope(kv_scope, &json!({"key": key, "valueBase64": b64(b"v")})),
            "put",
        );
        assert_eq!(kv_executor.execute(&op).await.status, "DONE");
    }
    let page = kv_executor
        .execute(&cell_op(
            "KV_LIST",
            kv_namespace,
            with_scope(kv_scope, &json!({"limit": 1})),
            "first",
        ))
        .await;
    assert_eq!(page.status, "DONE");
    let result = page.result.expect("page result");
    assert_eq!(result["complete"], json!(false));
    let kv_cursor = result["cursor"].as_str().expect("kv cursor").to_owned();
    assert_eq!(kv_cursor.len(), 512);
    let next = kv_executor
        .execute(&cell_op(
            "KV_LIST",
            kv_namespace,
            with_scope(kv_scope, &json!({"limit": 10, "cursor": kv_cursor})),
            "next",
        ))
        .await;
    assert_eq!(next.status, "DONE");
    assert_eq!(
        next.result.expect("next result")["keys"][0]["name"],
        json!("b")
    );

    let r2_scope = &fixture["scopes"]["r2"];
    let r2_bucket = r2_scope["bucketId"].as_str().expect("r2 bucketId");
    let r2_executor = R2OpsExecutor::new(Arc::new(MemoryR2Provider::new()));
    let long_r2_key = "a".repeat(1024);
    for key in [long_r2_key.as_str(), "b"] {
        let op = cell_op(
            "R2_PUT",
            r2_bucket,
            with_scope(r2_scope, &json!({"key": key, "bodyBase64": b64(b"v")})),
            "put",
        );
        assert_eq!(r2_executor.execute(&op).await.status, "DONE");
    }
    let page = r2_executor
        .execute(&cell_op(
            "R2_LIST",
            r2_bucket,
            with_scope(r2_scope, &json!({"limit": 1})),
            "first",
        ))
        .await;
    assert_eq!(page.status, "DONE");
    let result = page.result.expect("page result");
    assert_eq!(result["truncated"], json!(true));
    let r2_cursor = result["cursor"].as_str().expect("r2 cursor").to_owned();
    assert_eq!(r2_cursor.len(), 1024);
    let next = r2_executor
        .execute(&cell_op(
            "R2_LIST",
            r2_bucket,
            with_scope(r2_scope, &json!({"limit": 10, "cursor": r2_cursor})),
            "next",
        ))
        .await;
    assert_eq!(next.status, "DONE");
    assert_eq!(
        next.result.expect("next result")["objects"][0]["key"],
        json!("b")
    );
}
`
}
