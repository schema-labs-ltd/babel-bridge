//! Full logout is all-or-nothing locally, including the final OAuth delete.
use super::*;
use rusqlite::{types::Value, Connection};

const TABLES: &[&str] = &[
    "message_edits",
    "topic_jobs",
    "topic_label_jobs",
    "topic_assignments",
    "chat_topics",
    "topic_settings",
    "messages",
    "contacts",
    "translation_usage",
    "link_previews",
    "voice_notes",
    "translation_jobs",
    "pending_notifications",
    "outbox_attempts",
    "outbox",
    "mcp_send_records",
    "oauth_pending_auth",
    "oauth_authorization_codes",
    "oauth_access_tokens",
    "oauth_refresh_tokens",
    "oauth_clients",
];
const FILES: &[&str] = &["session.db", "session.db-wal", "session.db-shm"];

fn seed(state: &AppState, db: &Connection) {
    let store = &state.store;
    let chat = "test@g.us";
    store.upsert_contact(chat, None, None, None, 1).unwrap();
    store
        .update_conversation_settings(
            chat,
            &ConversationSettings {
                translation_enabled: true,
                ..Default::default()
            },
        )
        .unwrap();
    let mut message = feed_test_message("msg", chat, 1);
    message.original_text = Some("msg".into());
    store
        .add_message_with_notification(&message, Some(true))
        .unwrap();
    store.record_message_edit(&message, 2).unwrap().unwrap();
    store
        .record_usage(
            Some(chat),
            Some("msg"),
            &crate::translation::UsageInfo {
                input_tokens: 7,
                ..Default::default()
            },
            "detect_language",
        )
        .unwrap();
    store.save_voice_note("recording", "{}").unwrap();
    store.set_voice_setting(chat, "neutral").unwrap();
    store.claim_outbox("pending", "sample", "/test").unwrap();
    store
        .register_outbox_attempt(1, Some("pending"), None)
        .unwrap();
    store
        .claim_mcp_send("queued", &serde_json::json!({}))
        .unwrap();
    store_linked_oauth_grant(state, "client", "access", "refresh");
    db.execute_batch("
        INSERT INTO topic_settings VALUES ('test@g.us',1,'epoch');
        INSERT INTO chat_topics VALUES ('topic','test@g.us','Plans','plans');
        INSERT INTO topic_assignments VALUES ('msg','topic');
        INSERT INTO topic_jobs(message_id) VALUES ('msg');
        INSERT INTO topic_label_jobs(topic_id) VALUES ('topic');
        INSERT INTO link_previews(url,fetched_at) VALUES ('https://example.test',1);
        INSERT INTO app_settings VALUES ('message-tone:global','default'),('unrelated','keep');
        INSERT INTO oauth_pending_auth(session_key,client_id,redirect_uri,code_challenge,code_challenge_method,scope,created_at,expires_at)
            VALUES ('pending','client','https://example.test','fixture','S256','whatsapp.read',1,5000000000);
        INSERT INTO oauth_authorization_codes(code_hash,client_id,redirect_uri,code_challenge,code_challenge_method,scope,created_at,expires_at)
            VALUES ('sample','client','https://example.test','fixture','S256','whatsapp.read',1,5000000000);
    ").unwrap();
}

fn rows(db: &Connection, table: &str) -> Vec<Vec<Value>> {
    let mut query = db
        .prepare(&format!("SELECT * FROM {table} ORDER BY rowid"))
        .unwrap();
    let count = query.column_count();
    query
        .query_map([], |row| (0..count).map(|i| row.get(i)).collect())
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

async fn request_logout(
    state: &Arc<AppState>,
    token: &str,
    expected: StatusCode,
) -> serde_json::Value {
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/api/logout")
        .header(header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Body::empty())
        .unwrap();
    let response = create_router(state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), expected);
    let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .unwrap();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn failed_logout_keeps_data_session_and_bridge_until_same_client_retries() {
    for table in [
        "messages",
        "translation_jobs",
        "app_settings",
        "oauth_clients",
    ] {
        let (state, dir) = test_state(Some("secret"));
        let db = Connection::open(dir.join("messages.db")).unwrap();
        seed(&state, &db);
        let claim = state.store.claim_translation().unwrap().unwrap();
        let original: Vec<_> = TABLES
            .iter()
            .map(|table| {
                let saved = rows(&db, table);
                assert!(!saved.is_empty(), "missing fixture for {table}");
                (table, saved)
            })
            .collect();
        let settings = rows(&db, "app_settings");
        let token = generate_token();
        state
            .auth_tokens
            .write()
            .await
            .insert(token.clone(), i64::MAX);
        state
            .mcp_prepared_messages
            .write()
            .await
            .insert("draft".into(), serde_json::json!({"expiresAt":i64::MAX}));
        state.avatar_cache.write().await.insert(
            "contact".into(),
            ProfilePicture {
                url: None,
                fetched_at: 1,
            },
        );
        state
            .set_connected(true, Some("phone".into()), Some("name".into()))
            .await;
        let (tx, mut commands) = mpsc::channel(2);
        state.set_command_tx(tx).await;
        for file in FILES {
            std::fs::write(dir.join(file), b"session").unwrap();
        }
        let epoch = state.voice_epoch.load(Ordering::SeqCst);
        db.execute_batch(&format!(
            "CREATE TRIGGER fail_logout BEFORE DELETE ON {table}
            BEGIN SELECT RAISE(ABORT,'simulated failure'); END;"
        ))
        .unwrap();
        let response = request_logout(&state, &token, StatusCode::INTERNAL_SERVER_ERROR).await;
        assert_eq!(response["success"], false);
        assert!(response["error"]
            .as_str()
            .unwrap()
            .starts_with(if table == "oauth_clients" {
                "Failed to clear OAuth tokens"
            } else {
                "Failed to clear data"
            }));
        for (name, saved) in original {
            assert_eq!(
                rows(&db, name),
                saved,
                "{name} changed on failure at {table}"
            );
        }
        assert_eq!(rows(&db, "app_settings"), settings);
        assert!(state.store.translation_input(&claim).unwrap().is_some());
        assert_eq!(state.voice_epoch.load(Ordering::SeqCst), epoch);
        assert_eq!(status_code_for(state.clone(), &token).await, StatusCode::OK);
        assert!(state
            .mcp_prepared_messages
            .read()
            .await
            .contains_key("draft"));
        assert!(state.avatar_cache.read().await.contains_key("contact"));
        assert!(*state.connected.read().await);
        assert_eq!(
            *state.connection_state.read().await,
            WhatsAppConnectionState::Connected
        );
        assert_eq!(state.phone.read().await.as_deref(), Some("phone"));
        assert_eq!(state.name.read().await.as_deref(), Some("name"));
        assert!(commands.try_recv().is_err());
        assert!(!state.take_session_reset_request());
        for file in FILES {
            assert_eq!(std::fs::read(dir.join(file)).unwrap(), b"session");
        }
        // A rollback must also release the write lock and leave the store usable.
        state
            .store
            .set_voice_setting("outgoing", "neutral")
            .unwrap();
        assert_eq!(state.store.voice_setting("outgoing").unwrap(), "neutral");
        db.execute_batch("DROP TRIGGER fail_logout").unwrap();
        let response = request_logout(&state, &token, StatusCode::OK).await;
        assert_eq!(response["success"], true);
        for name in TABLES {
            assert!(
                rows(&db, name).is_empty(),
                "{name} survived successful logout"
            );
        }
        let retained: Vec<_> = settings.into_iter().filter(|row| {
            !matches!(&row[0], Value::Text(key) if key.starts_with("voice:") || key.starts_with("message-tone:"))
        }).collect();
        assert_eq!(rows(&db, "app_settings"), retained);
        assert_eq!(state.voice_epoch.load(Ordering::SeqCst), epoch + 1);
        assert!(state.auth_tokens.read().await.is_empty());
        assert!(state.avatar_cache.read().await.is_empty());
        assert!(state.mcp_prepared_messages.read().await.is_empty());
        assert!(!*state.connected.read().await);
        assert_eq!(
            *state.connection_state.read().await,
            WhatsAppConnectionState::LinkingRequired
        );
        assert!(matches!(commands.try_recv(), Ok(BridgeCommand::Logout)));
        assert!(commands.try_recv().is_err());
        assert!(state.take_session_reset_request());
        for file in FILES {
            assert!(
                dir.join(file).exists(),
                "the running bridge still owns {file}"
            );
        }
        drop(db);
        drop(state);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
