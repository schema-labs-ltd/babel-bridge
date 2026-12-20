use super::*;
use crate::storage::PushDevice;
use std::sync::Mutex;

#[tokio::test]
async fn device_push_test_requires_auth_and_a_matching_registration() {
    let (state, data_dir) = test_state(Some("secret"));
    let token = "a1".repeat(32);
    let body = serde_json::json!({
        "installationId": "sample-phone", "environment": "production", "token": token,
    });
    let app = create_router(state.clone());
    let post = |body: serde_json::Value, signed_in: bool| {
        let mut request = HttpRequest::builder()
            .method("POST")
            .uri("/api/push/test-device")
            .header(header::CONTENT_TYPE, "application/json");
        if signed_in {
            request = request.header(header::AUTHORIZATION, "Bearer session");
        }
        app.clone()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
    };
    let response = post(body.clone(), false).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    state
        .auth_tokens
        .write()
        .await
        .insert("session".into(), chrono::Utc::now().timestamp() + 60);
    state
        .store
        .register_push_device("sample-phone", &token, "production")
        .unwrap();
    state
        .store
        .register_push_device("other-phone", &"b2".repeat(32), "sandbox")
        .unwrap();
    let response = post(serde_json::json!(token), true).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        serde_json::json!({"error": "Invalid push device registration"})
    );
    let before = state.store.list_push_registrations().unwrap();
    for (key, value, expected) in [
        ("installationId", "  ", StatusCode::BAD_REQUEST),
        ("token", "not-hex", StatusCode::BAD_REQUEST),
        ("environment", "unknown", StatusCode::BAD_REQUEST),
        ("installationId", "other-phone", StatusCode::CONFLICT),
        ("token", &"b2".repeat(32), StatusCode::CONFLICT),
        ("environment", "sandbox", StatusCode::CONFLICT),
    ] {
        let mut changed = body.clone();
        changed[key] = serde_json::json!(value);
        let response = post(changed, true).await.unwrap();
        assert_eq!(response.status(), expected, "invalid {key}");
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        let error: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(error["error"].is_string());
        assert!(!error.to_string().contains("sample-phone"));
        assert!(!error.to_string().contains(&token));
    }
    let mut normalized = body;
    normalized["token"] = serde_json::json!(token.to_uppercase());
    normalized["environment"] = serde_json::json!(" PRODUCTION ");
    let response = post(normalized, true).await.unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        serde_json::json!({"error":"push_disabled"})
    );
    assert_eq!(state.store.list_push_registrations().unwrap(), before);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[derive(Default)]
struct RecordingProvider {
    sent: Mutex<Vec<PushDevice>>,
}

#[async_trait::async_trait]
impl PushSender for RecordingProvider {
    async fn send(
        &self,
        device: &PushDevice,
        notification: &PushNotification,
    ) -> anyhow::Result<ApnsSendOutcome> {
        assert_eq!(notification, &PushNotification::test());
        self.sent.lock().unwrap().push(device.clone());
        match device.installation_id.as_str() {
            "stale" => Ok(ApnsSendOutcome::RemoveDevice),
            "unavailable" => anyhow::bail!("private provider response"),
            _ => Ok(ApnsSendOutcome::Delivered),
        }
    }
}

// Re-register while the send is in flight, before returning the rejection.
// No timer, real provider or second server is needed to reproduce the race.
struct RefreshingProvider(MessageStore);

#[async_trait::async_trait]
impl PushSender for RefreshingProvider {
    async fn send(
        &self,
        device: &PushDevice,
        _: &PushNotification,
    ) -> anyhow::Result<ApnsSendOutcome> {
        match device.installation_id.as_str() {
            "refreshed" => self.0.register_push_device(
                &device.installation_id,
                &device.token,
                &device.environment,
            )?,
            "switched" => {
                self.0
                    .register_push_device(&device.installation_id, &device.token, "production")?
            }
            "unavailable" => anyhow::bail!("private provider detail {}", device.token),
            "healthy" => return Ok(ApnsSendOutcome::Delivered),
            "stale" => {}
            _ => panic!("unexpected test registration"),
        }
        Ok(ApnsSendOutcome::RemoveDevice)
    }
}

fn state_with_refresh_during_push() -> (Arc<AppState>, PathBuf) {
    let (mut state, data_dir) = test_state(None);
    let provider = RefreshingProvider(state.store.clone());
    Arc::get_mut(&mut state).unwrap().push_notifications = Some(Arc::new(provider));
    for (id, token) in [
        ("healthy", "a1"),
        ("refreshed", "b2"),
        ("stale", "c3"),
        ("switched", "d4"),
        ("unavailable", "e5"),
    ] {
        state
            .store
            .register_push_device(id, &token.repeat(32), "sandbox")
            .unwrap();
    }
    (state, data_dir)
}

fn check_remaining_registrations(state: &AppState) {
    let devices = state.store.list_push_registrations().unwrap();
    let remaining: Vec<_> = devices
        .iter()
        .map(|d| {
            (
                d.device.installation_id.as_str(),
                d.device.environment.as_str(),
            )
        })
        .collect();
    assert_eq!(
        remaining,
        [
            ("healthy", "sandbox"),
            ("refreshed", "sandbox"),
            ("switched", "production"),
            ("unavailable", "sandbox"),
        ]
    );
}

fn capture_push_logs() -> (Arc<Mutex<Vec<u8>>>, tracing::subscriber::DefaultGuard) {
    let buf = Arc::new(Mutex::new(Vec::<u8>::new()));
    let subscriber = tracing_subscriber::fmt()
        .with_ansi(false)
        .without_time()
        .with_target(false)
        .with_writer({
            let buf = buf.clone();
            move || LogCapture(buf.clone())
        })
        .finish();
    (buf, crate::log_privacy::capture_on_this_thread(subscriber))
}

fn queue_incoming(state: &AppState, id: &str) -> StoredMessage {
    let message = feed_test_message(id, "group@example.test", 1);
    state
        .store
        .upsert_contact(&message.contact_id, None, None, Some("group"), 1)
        .unwrap();
    state
        .store
        .add_message_with_notification(&message, Some(false))
        .unwrap();
    message
}

#[tokio::test]
async fn push_failures_never_log_provider_text_or_device_identifiers() {
    let (state, data_dir) = state_with_refresh_during_push();
    let (buf, _guard) = capture_push_logs();
    // Each queued message gets one attempt per installation. Repeated
    // provider outcomes must still be logged only once across messages.
    for id in ["incoming", "incoming-next"] {
        state
            .send_push_notification(&queue_incoming(&state, id))
            .await;
    }
    state
        .store
        .register_push_device("healthy", &"a1".repeat(32), "production")
        .unwrap();
    state
        .send_push_notification(&queue_incoming(&state, "incoming-last"))
        .await;
    let response = send_test_push_notification(State(state)).await;
    assert_eq!(response.status(), StatusCode::OK);
    let logs = String::from_utf8(buf.lock().unwrap().clone()).unwrap();
    for marker in [
        "APNs live sandbox accepted",
        "APNs live production accepted",
        "APNs live sandbox device-rejected",
        "APNs live production device-rejected",
        "APNs live sandbox failed",
    ] {
        assert_eq!(logs.matches(marker).count(), 1, "expected one {marker}");
    }
    assert!(logs.contains("Failed to send APNs test notification"));
    assert!(!logs.contains("private provider detail"));
    assert!(!logs.contains("unavailable"));
    assert!(!logs.contains(&"e5".repeat(32)));
    assert!(!logs.contains("group@example.test"));
    assert!(!logs.contains("incoming"));
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn push_evidence_only_counts_eligible_live_notifications() {
    let (mut state, data_dir) = test_state(None);
    let (buf, _guard) = capture_push_logs();
    let mut message = feed_test_message("example", "group@example.test", 1);
    state.send_push_notification(&message).await;
    Arc::get_mut(&mut state).unwrap().push_notifications =
        Some(Arc::new(RecordingProvider::default()));
    message.content_type = "reaction".into();
    state.send_push_notification(&message).await;
    let logs = || String::from_utf8(buf.lock().unwrap().clone()).unwrap();
    assert!(!logs().contains("APNs live"));

    message.content_type = "text".into();
    state.send_push_notification(&message).await;
    state.send_push_notification(&message).await;
    assert_eq!(logs().matches("APNs live no-registrations").count(), 1);
    state
        .store
        .register_push_device("test", &"aa".repeat(32), "production")
        .unwrap();
    let response = send_test_push_notification(State(state)).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(logs().matches("APNs live").count(), 1);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn incoming_push_preserves_reregistered_devices() {
    let (state, data_dir) = state_with_refresh_during_push();
    let message = queue_incoming(&state, "incoming");
    state.send_push_notification(&message).await;
    check_remaining_registrations(&state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn broadcast_push_preserves_reregistered_devices_and_counts_actual_deletions() {
    let (state, data_dir) = state_with_refresh_during_push();
    let request = HttpRequest::builder()
        .method("POST")
        .uri("/api/push/test")
        .body(Body::empty())
        .unwrap();
    let response = create_router(state.clone()).oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let bytes = axum::body::to_bytes(response.into_body(), 1024)
        .await
        .unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
        serde_json::json!({"success":true,"delivered":1,"removed":1,"failed":3}),
    );
    check_remaining_registrations(&state);
    let _ = std::fs::remove_dir_all(data_dir);
}

#[tokio::test]
async fn a_device_test_only_sends_the_fixed_alert_to_the_selected_registration() {
    let (mut state, data_dir) = test_state(Some("secret"));
    let (logs, _guard) = capture_push_logs();
    let provider = Arc::new(RecordingProvider::default());
    Arc::get_mut(&mut state).unwrap().push_notifications = Some(provider.clone());
    state
        .auth_tokens
        .write()
        .await
        .insert("session".into(), chrono::Utc::now().timestamp() + 60);
    let app = create_router(state.clone());
    for (id, token, env) in [
        ("one", "a1", "production"),
        ("two", "b2", "production"),
        ("stale", "c3", "sandbox"),
        ("unavailable", "d4", "production"),
        ("development", "e5", "sandbox"),
    ] {
        state
            .store
            .register_push_device(id, &token.repeat(32), env)
            .unwrap();
    }
    let before = state.store.list_push_registrations().unwrap();
    for registration in &before {
        let target = &registration.device;
        let body = serde_json::json!({
            "installationId": target.installation_id, "token": target.token,
            "environment":target.environment, "body":"never forward input",
        });
        let request = HttpRequest::builder()
            .method("POST")
            .uri("/api/push/test-device")
            .header(header::AUTHORIZATION, "Bearer session")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        let (status, result) = match target.installation_id.as_str() {
            "stale" => (
                StatusCode::GONE,
                serde_json::json!({"error":"push_device_rejected"}),
            ),
            "unavailable" => (
                StatusCode::BAD_GATEWAY,
                serde_json::json!({"error":"push_provider_failed"}),
            ),
            _ => (StatusCode::OK, serde_json::json!({"success":true})),
        };
        assert_eq!(response.status(), status);
        let bytes = axum::body::to_bytes(response.into_body(), 1024)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&bytes).unwrap(),
            result
        );
        let sent = std::mem::take(&mut *provider.sent.lock().unwrap());
        assert_eq!(sent, std::slice::from_ref(target));
        assert_eq!(state.store.list_push_registrations().unwrap(), before);
    }
    assert!(!String::from_utf8(logs.lock().unwrap().clone())
        .unwrap()
        .contains("APNs live"));
    let _ = std::fs::remove_dir_all(data_dir);
}
