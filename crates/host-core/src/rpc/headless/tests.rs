use super::*;

fn fixture() -> (tempfile::TempDir, State) {
    let dir = tempfile::tempdir().unwrap();
    let mut app = AppState::open(dir.path()).unwrap();
    app.handshook = true;
    (dir, Arc::new(Mutex::new(app)))
}

#[tokio::test]
async fn invisible_private_scratch_and_selective_cleanup() {
    let (_dir, state) = fixture();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rpc = |method, params| handle_request(state.clone(), method, params, tx.clone());
    let before = rpc("session.list", json!({})).await.unwrap();
    let s = rpc("session.createHeadless", json!({})).await.unwrap();
    let summary = &s["session"];
    assert_eq!(summary["mode"], "agent");
    assert_eq!(summary["permissionMode"], "inherit");
    assert!(summary["projectPath"].is_null());
    let id = summary["id"].as_str().unwrap();
    assert!(sessions::session_summary(&state.lock().await.db, id)
        .unwrap()
        .is_none());
    assert_eq!(rpc("session.list", json!({})).await.unwrap(), before);
    let path = rpc(
        "session.ensureScratchDirectory",
        json!({"sessionId":id,"projectPath":null}),
    )
    .await
    .unwrap();
    let root = PathBuf::from(path["path"].as_str().unwrap());
    std::fs::write(root.join("private.txt"), "private-content").unwrap();
    let call = json!({"sessionId":id,"toolName":"Read","mode":"agent","toolCallId":"r","args":{"path":"private.txt"}});
    let result = rpc("tools.execute", call.clone()).await.unwrap();
    assert_eq!(result["ok"], true, "{result}");
    assert!(result.to_string().contains("private-content"));
    assert!(rx.try_recv().is_err());
    rpc("session.deleteHeadless", json!({"sessionId":id}))
        .await
        .unwrap();
    assert!(!root.exists());
    assert!(rpc("tools.execute", call).await.is_err());
    let normal = rpc("session.create", json!({})).await.unwrap();
    let normal_id = normal["session"]["id"].as_str().unwrap();
    assert!(
        rpc("session.deleteHeadless", json!({"sessionId":normal_id}))
            .await
            .is_err()
    );
    assert!(sessions::session_summary(&state.lock().await.db, normal_id)
        .unwrap()
        .is_some());
}

#[tokio::test]
async fn bound_dispatch_honors_live_permission_and_never_prompts() {
    let (_dir, state) = fixture();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rpc = |method, params| handle_request(state.clone(), method, params, tx.clone());
    let turn = uuid::Uuid::new_v4().to_string();
    let s = rpc("session.createHeadless", json!({"turnId":turn}))
        .await
        .unwrap();
    let id = &s["session"]["id"];
    let todo = rpc("tools.execute",json!({"sessionId":id,"turnId":turn,"toolName":"TodoWrite","toolCallId":"todo","mode":"agent","args":{"todos":[{"content":"private","status":"pending"}]}})).await.unwrap();
    assert_eq!(todo["ok"], true, "{todo}");
    let mut call = json!({"sessionId":id,"toolName":"mcp_test","toolCallId":"t","mode":"agent","ptcBinding":"binding","args":{}});
    assert!(rpc("tools.execute", call.clone()).await.is_err());
    call["turnId"] = json!(turn);
    let denied = tokio::time::timeout(Duration::from_secs(3), rpc("tools.execute", call.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(denied["errorCode"], "TOOL_DENIED");
    assert!(rx.try_recv().is_err());
    state
        .lock()
        .await
        .db
        .set_setting("app", &json!({"defaultPermissionMode":"auto"}))
        .unwrap();
    let dispatch = async {
        let msg: Value = serde_json::from_str(&rx.recv().await.unwrap()).unwrap();
        assert_eq!(msg["method"], "plugins.execute");
        assert_eq!(msg["params"]["turnId"], turn);
        assert_eq!(msg["params"]["ptcBinding"], "binding");
        rpc(
            "plugins.resolveExecution",
            json!({"executionId":msg["params"]["executionId"],"ok":true,"content":"done"}),
        )
        .await
        .unwrap();
    };
    let result = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(rpc("tools.execute", call), dispatch)
    })
    .await
    .unwrap()
    .0
    .unwrap();
    assert_eq!(result["content"], "done");
    rpc("session.deleteHeadless", json!({"sessionId":id}))
        .await
        .unwrap();
}

#[tokio::test]
async fn parent_ceiling_blocks_auto_and_background_calls() {
    let (_dir, state) = fixture();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rpc = |method, params| handle_request(state.clone(), method, params, tx.clone());
    let normal = rpc("session.create", json!({"mode":"agent"}))
        .await
        .unwrap();
    let parent = normal["session"]["id"].as_str().unwrap();
    let owner = {
        let app = state.lock().await;
        app.db
            .set_setting("app", &json!({"defaultPermissionMode":"auto"}))
            .unwrap();
        let owner = sessions::begin_turn(&app.db, parent, None, None).unwrap();
        turn_permissions::record(app.db.conn(), &owner, "ask").unwrap();
        owner
    };
    let create = |turn: &str| {
        rpc(
            "session.createHeadless",
            json!({"inheritPermissionFromSessionId":parent,"inheritPermissionFromTurnId":turn}),
        )
    };
    assert!(create("not-a-real-turn").await.is_err());
    let child = create(&owner).await.unwrap();
    let id = &child["session"]["id"];
    let mut call =
        json!({"sessionId":id,"toolName":"mcp_test","toolCallId":"check","mode":"agent","args":{}});
    let denied = tokio::time::timeout(Duration::from_secs(3), rpc("tools.execute", call.clone()))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(denied["errorCode"], "TOOL_DENIED");
    call["permissionScope"] = json!("auto");
    assert!(rpc("tools.execute", call).await.is_err());
    let bash = json!({"sessionId":id,"toolName":"Bash","toolCallId":"shell","mode":"agent","runInBackground":true,"args":{"command":"echo test"}});
    assert!(rpc("tools.execute", bash).await.is_err());
    assert!(rx.try_recv().is_err());
    rpc("session.deleteHeadless", json!({"sessionId":id}))
        .await
        .unwrap();
}
