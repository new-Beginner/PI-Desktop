//! Private tool sessions never enter the profile database. Only tool routing
//! and scratch resolution can see them; ordinary session RPCs cannot.
use super::*;
use crate::state::HeadlessSession;

type State = Arc<Mutex<AppState>>;
type Tx = mpsc::UnboundedSender<String>;

fn internal(error: impl ToString) -> JsonRpcError {
    rpc_err(1000, error.to_string(), "INTERNAL")
}

fn denied() -> JsonRpcError {
    rpc_err(1001, "invalid headless tool context", "PERMISSION_DENIED")
}

fn parent_ceiling(st: &AppState, parent: Option<&str>) -> Result<Option<String>, JsonRpcError> {
    let Some(id) = parent else { return Ok(None) };
    let auth = crate::mode_runs::authorization(&st.db, id)
        .map_err(internal)?
        .ok_or_else(denied)?;
    if auth.mode != "agent" || auth.permission_mode() != "agent" {
        return Err(denied());
    }
    turn_permissions::effective_tool_mode(&st.db, id, None, None, &auth)
        .map(Some)
        .map_err(internal)
}

pub(super) async fn create(state: State, params: Value) -> Result<Value, JsonRpcError> {
    if !params.as_object().is_some_and(|obj| {
        obj.keys().all(|key| {
            matches!(
                key.as_str(),
                "turnId" | "inheritPermissionFromSessionId" | "inheritPermissionFromTurnId"
            )
        })
    }) {
        return Err(rpc_err(
            1002,
            "invalid headless parameters",
            "INVALID_PARAMS",
        ));
    }
    let turn_id = params
        .get("turnId")
        .map(|v| {
            v.as_str()
                .filter(|id| uuid::Uuid::parse_str(id).is_ok())
                .map(str::to_owned)
                .ok_or_else(|| rpc_err(1002, "turnId must be a UUID", "INVALID_PARAMS"))
        })
        .transpose()?;
    let parent = permission_parent_param(&params)?;
    let (dir, budget, ceiling) = {
        let st = state.lock().await;
        let mut ceiling = parent_ceiling(&st, parent.as_deref())?;
        if let Some(value) = params.get("inheritPermissionFromTurnId") {
            let session = parent.as_deref().ok_or_else(denied)?;
            let turn = value
                .as_str()
                .filter(|s| !s.is_empty() && s.trim() == *s)
                .ok_or_else(denied)?;
            let bound: bool = st
                .db
                .conn()
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM turns WHERE id = ?1 AND session_id = ?2)",
                    [turn, session],
                    |row| row.get(0),
                )
                .map_err(internal)?;
            if !bound {
                return Err(denied());
            }
            let named =
                turn_permissions::for_call(st.db.conn(), session, Some(turn)).map_err(internal)?;
            ceiling = ceiling.map(|mode| turn_permissions::clamp(mode, named.as_deref()));
        }
        (st.data_dir.clone(), st.tool_budget.clone(), ceiling)
    };
    let child = tokio::task::spawn_blocking(move || AppState::for_headless(&dir, budget))
        .await
        .map_err(internal)?
        .map_err(internal)?;
    let summary = sessions::create_session_with_options(
        &child.db,
        sessions::SessionCreateOptions {
            mode: Some("agent".into()),
            permission_mode: Some("inherit".into()),
            ..Default::default()
        },
    )
    .map_err(internal)?;
    let id = summary.id.clone();
    let scratch = scratch::session_dir(&child.data_dir, &id).ok_or_else(denied)?;
    if !scratch::ensure_directory(&scratch).map_err(internal)? {
        return Err(denied());
    }
    // TodoWrite verifies a running owner transactionally. Bind the supplied
    // UUID in this private database only, without a regular turn lifecycle.
    if let Some(turn) = &turn_id {
        child
            .db
            .conn()
            .execute(
                "INSERT INTO turns (id,session_id,started_at) VALUES (?1,?2,?3)",
                rusqlite::params![turn, id, crate::db::now_ms()],
            )
            .map_err(internal)?;
    }
    let session = remote_tools::session_value(&child.db, summary)?;
    let mut st = state.lock().await;
    check_request_authorization(&st)?;
    st.headless.insert(
        id,
        HeadlessSession {
            state: Arc::new(Mutex::new(child)),
            turn_id,
            parent,
            ceiling,
        },
    );
    Ok(json!({"session":session}))
}

pub(super) async fn delete(state: State, params: Value) -> Result<Value, JsonRpcError> {
    let id = params
        .get("sessionId")
        .and_then(Value::as_str)
        .ok_or_else(|| rpc_err(1002, "sessionId required", "INVALID_PARAMS"))?;
    let child = state
        .lock()
        .await
        .headless
        .remove(id)
        .ok_or_else(|| rpc_err(1007, "headless session not found", "NOT_FOUND"))?;
    child.state.lock().await.shutdown();
    Ok(json!({"ok":true}))
}

pub(super) async fn route(
    state: State,
    method: &str,
    params: &Value,
    tx: Tx,
) -> Result<(State, Option<String>, Tx), JsonRpcError> {
    let st = state.lock().await;
    let Some(child) = params
        .get("sessionId")
        .and_then(Value::as_str)
        .and_then(|id| st.headless.get(id))
    else {
        drop(st);
        return Ok((state, None, tx));
    };
    let mut mode = turn_permissions::default_mode(&st.db);
    let mut dispatch = false;
    if method == "tools.execute" {
        let p: ToolsExecuteParams = serde_json::from_value(params.clone())
            .map_err(|e| rpc_err(1002, e.to_string(), "INVALID_PARAMS"))?;
        dispatch = tools::is_desktop_dispatched(&p.tool_name);
        if child.turn_id != p.turn_id
            || p.permission_scope.is_some()
            || p.delegation_id.is_some()
            || p.background_subagent
            || p.mode_gate.is_some()
            || p.run_in_background
            || p.yield_after_initial_wait
            || (p.tool_name == "Bash"
                && ["runInBackground", "notifyOnExit"]
                    .iter()
                    .any(|key| p.args.get(key).and_then(Value::as_bool) == Some(true)))
            || p.file_batch_ticket.is_some()
            || p.write_scope.is_some()
            || (!dispatch
                && !crate::file_resources::is_file_tool(&p.tool_name)
                && !matches!(p.tool_name.as_str(), "Bash" | "TodoWrite"))
        {
            return Err(denied());
        }
        // Neither a later parent-mode change nor the end of a ceiling-bound
        // parent turn may widen authority granted at creation.
        mode = turn_permissions::clamp(mode, child.ceiling.as_deref());
        mode = turn_permissions::clamp(
            mode,
            parent_ceiling(&st, child.parent.as_deref())?.as_deref(),
        );
    }
    // Only plugins.execute needs the real transport. Never send file review
    // or artifact events to an ordinary renderer for private work.
    let tx = if dispatch {
        tx
    } else {
        mpsc::unbounded_channel().0
    };
    Ok((child.state.clone(), Some(mode), tx))
}

pub(super) async fn take_execution(st: &mut AppState, id: &str) -> Option<oneshot::Sender<Value>> {
    for child in st.headless.values_mut() {
        if let Some(sender) = child.state.lock().await.plugin_execs.remove(id) {
            return Some(sender);
        }
    }
    None
}

#[cfg(test)]
mod tests;
