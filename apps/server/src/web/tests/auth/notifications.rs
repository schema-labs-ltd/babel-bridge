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
    let before = state.store.list_push_devices().unwrap();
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
    assert_eq!(state.store.list_push_devices().unwrap(), before);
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

#[tokio::test]
async fn a_device_test_only_sends_the_fixed_alert_to_the_selected_registration() {
    let (mut state, data_dir) = test_state(Some("secret"));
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
    let before = state.store.list_push_devices().unwrap();
    for target in &before {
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
        assert_eq!(state.store.list_push_devices().unwrap(), before);
    }
    let _ = std::fs::remove_dir_all(data_dir);
}
