//! Explicit, read-only saved-message lookups. Neither route goes through the
//! normal history loader, which can enqueue work for displayed messages.
use super::*;
use crate::storage::saved::{Cursor, Target};
use axum::extract::rejection::JsonRejection;

const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Search {
    query: String,
    cursor: Option<Cursor>,
}

// Capture the account before even the body can block, and check again after
// generating the response. An expired session must not receive a snapshot.
pub(super) async fn authenticated(state: Arc<AppState>, req: Request, next: Next) -> Response {
    let epoch = state.voice_epoch.load(Ordering::SeqCst);
    let token = auth::bearer_token(req.headers());
    let mut response = require_web_auth(state.clone(), req, next).await;
    let tokens = state.auth_tokens.read().await;
    let _account = state.translation_account.lock().unwrap();
    if epoch != state.voice_epoch.load(Ordering::SeqCst)
        || (state.password.is_some()
            && token
                .as_ref()
                .and_then(|key| tokens.get(key))
                .is_none_or(|&expiry| expiry <= chrono::Utc::now().timestamp()))
    {
        response = StatusCode::UNAUTHORIZED.into_response();
    }
    response.headers_mut().insert(
        header::CACHE_CONTROL,
        axum::http::HeaderValue::from_static("no-store"),
    );
    response
}

fn valid_query(query: &str) -> bool {
    !query.is_empty() && query.chars().count() <= 120
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= 512 && !id.chars().any(char::is_control)
}

fn failure(status: StatusCode, code: &'static str) -> Response {
    (status, Json(serde_json::json!({"error":code}))).into_response()
}

pub(super) async fn search(
    State(state): State<Arc<AppState>>,
    body: Result<Json<Search>, JsonRejection>,
) -> Response {
    let Ok(Json(search)) = body else {
        return failure(StatusCode::BAD_REQUEST, "invalid_search");
    };
    let query = search.query.trim();
    if !valid_query(query)
        || search
            .cursor
            .as_ref()
            .is_some_and(|c| !valid_id(&c.message_id))
    {
        return failure(StatusCode::BAD_REQUEST, "invalid_search");
    }
    match tokio::time::timeout(
        TIMEOUT,
        state.store.search_saved(query.to_owned(), search.cursor),
    )
    .await
    {
        Ok(Ok(page)) => Json(page).into_response(),
        _ => failure(StatusCode::SERVICE_UNAVAILABLE, "search_unavailable"),
    }
}

pub(super) async fn context(
    State(state): State<Arc<AppState>>,
    body: Result<Json<Target>, JsonRejection>,
) -> Response {
    let Ok(Json(mut target)) = body else {
        return failure(StatusCode::BAD_REQUEST, "invalid_target");
    };
    target.query = target.query.map(|q| q.trim().to_owned());
    if target.query.as_ref().is_some_and(|q| !valid_query(q))
        || !valid_id(&target.message_id)
        || !valid_id(&target.contact_id)
    {
        return failure(StatusCode::BAD_REQUEST, "invalid_target");
    }
    match tokio::time::timeout(TIMEOUT, state.store.saved_context(target)).await {
        Ok(Ok(Some(context))) => Json(context).into_response(),
        Ok(Ok(None)) => failure(StatusCode::NOT_FOUND, "message_unavailable"),
        _ => failure(StatusCode::SERVICE_UNAVAILABLE, "search_unavailable"),
    }
}
