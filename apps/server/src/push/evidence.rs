//! Log the first observation of each fixed outcome since server start.
//! The live-message path owns this state. Explicit test alerts never touch it.

use super::ApnsSendOutcome;
use std::{collections::HashSet, sync::Mutex};

#[derive(Debug, thiserror::Error, Clone, Copy, PartialEq, Eq)]
pub(super) enum PushFailure {
    #[error("APNs authorization failed")]
    Authorization,
    #[error("APNs topic rejected")]
    Topic,
    #[error("APNs transport failed")]
    Transport,
    #[error("APNs request construction failed")]
    InvalidRequest,
    #[error("APNs rejected the request")]
    Rejected,
}

impl PushFailure {
    pub(super) fn from_request(error: reqwest::Error) -> Self {
        if error.is_builder() {
            Self::InvalidRequest
        } else {
            Self::Transport
        }
    }
}

#[derive(Default)]
pub(crate) struct LivePushEvidence {
    seen: Mutex<HashSet<(&'static str, &'static str)>>,
}

impl LivePushEvidence {
    fn first(&self, environment: &'static str, outcome: &'static str) -> bool {
        self.seen
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((environment, outcome))
    }

    pub(crate) fn no_registrations(&self) {
        if self.first("", "no-registrations") {
            tracing::info!("APNs live no-registrations");
        }
    }

    pub(crate) fn registration_error(&self) {
        if self.first("", "registration-error") {
            tracing::warn!("APNs live registration-error");
        }
    }

    pub(crate) fn record(&self, environment: &str, result: &anyhow::Result<ApnsSendOutcome>) {
        let environment = match environment {
            "production" => "production",
            "sandbox" => "sandbox",
            _ => "unknown",
        };
        let outcome = match result {
            Ok(ApnsSendOutcome::Delivered) => "accepted",
            Ok(ApnsSendOutcome::RemoveDevice) => "device-rejected",
            Ok(ApnsSendOutcome::RemoveDeviceForTopic) => "topic-rejected",
            Err(error) => match error.downcast_ref::<PushFailure>() {
                Some(PushFailure::Authorization) => "authorization-failed",
                Some(PushFailure::Topic) => "topic-rejected",
                Some(PushFailure::Transport) => "transport-failed",
                Some(PushFailure::Rejected) => "provider-rejected",
                Some(PushFailure::InvalidRequest) | None => "failed",
            },
        };
        if self.first(environment, outcome) {
            if outcome == "accepted" {
                tracing::info!("APNs live {environment} accepted");
            } else {
                tracing::warn!("APNs live {environment} {outcome}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::push::ApnsRequestOutcome;
    use reqwest::StatusCode;

    #[test]
    fn push_evidence_is_bounded_during_concurrent_sends() {
        let evidence = LivePushEvidence::default();
        let barrier = std::sync::Barrier::new(8);
        std::thread::scope(|scope| {
            let threads: Vec<_> = (0..8)
                .map(|_| {
                    scope.spawn(|| {
                        barrier.wait();
                        evidence.first("production", "accepted")
                    })
                })
                .collect();
            let emitted = threads
                .into_iter()
                .map(|h| h.join().unwrap())
                .filter(|v| *v)
                .count();
            assert_eq!(emitted, 1);
        });
        assert!(evidence.first("sandbox", "accepted"));
        assert!(evidence.first("production", "device-rejected"));
        assert!(LivePushEvidence::default().first("production", "accepted"));
    }

    #[test]
    fn push_failures_are_fixed_categories_and_keep_the_existing_retry_policy() {
        for (reason, expected, retry) in [
            (
                Some("InvalidProviderToken"),
                PushFailure::Authorization,
                true,
            ),
            (
                Some("ExpiredProviderToken"),
                PushFailure::Authorization,
                true,
            ),
            (
                Some("MissingProviderToken"),
                PushFailure::Authorization,
                false,
            ),
            (Some("BadTopic"), PushFailure::Topic, false),
            (Some("TopicDisallowed"), PushFailure::Topic, false),
            (
                Some("UnrelatedKeyIdInToken"),
                PushFailure::Authorization,
                false,
            ),
            (None, PushFailure::Authorization, false),
        ] {
            let result = ApnsRequestOutcome::rejection(StatusCode::FORBIDDEN, reason);
            assert_eq!(
                matches!(result, ApnsRequestOutcome::RefreshProviderToken),
                retry
            );
            let error = result.into_send_result().unwrap_err();
            assert_eq!(error.downcast_ref::<PushFailure>(), Some(&expected));
        }
        for reason in [
            Some("ServiceUnavailable"),
            Some("secret\nAPNs live production accepted"),
            None,
        ] {
            let result = ApnsRequestOutcome::rejection(StatusCode::SERVICE_UNAVAILABLE, reason);
            let error = result.into_send_result().unwrap_err();
            assert_eq!(
                error.downcast_ref::<PushFailure>(),
                Some(&PushFailure::Rejected)
            );
            assert!(!format!("{error:?}").contains("secret"));
        }
    }

    #[tokio::test]
    async fn push_request_construction_does_not_imply_network_failure() {
        let error = reqwest::Client::new()
            .post("http://127.0.0.1")
            .header("apns-topic", "secret\ninvalid")
            .build()
            .unwrap_err();
        let failure = PushFailure::from_request(error);
        assert_eq!(failure, PushFailure::InvalidRequest);
        assert!(!failure.to_string().contains("secret"));
    }

    #[test]
    fn push_device_rejections_still_request_cleanup() {
        for (status, reason, expected) in [
            (StatusCode::GONE, None, ApnsSendOutcome::RemoveDevice),
            (
                StatusCode::BAD_REQUEST,
                Some("BadDeviceToken"),
                ApnsSendOutcome::RemoveDevice,
            ),
            (
                StatusCode::GONE,
                Some("Unregistered"),
                ApnsSendOutcome::RemoveDevice,
            ),
            (
                StatusCode::BAD_REQUEST,
                Some("DeviceTokenNotForTopic"),
                ApnsSendOutcome::RemoveDeviceForTopic,
            ),
        ] {
            let result = ApnsRequestOutcome::rejection(status, reason);
            assert_eq!(result.into_send_result().unwrap(), expected);
        }
    }

    #[test]
    fn push_evidence_never_uses_dynamic_data_as_an_environment_or_reason() {
        let evidence = LivePushEvidence::default();
        for _ in 0..3 {
            evidence.record("private data", &Err(anyhow::anyhow!("private response")));
            evidence.record("production", &Err(PushFailure::Transport.into()));
            evidence.record("sandbox", &Err(PushFailure::Topic.into()));
            evidence.record("sandbox", &Ok(ApnsSendOutcome::RemoveDeviceForTopic));
        }
        assert_eq!(
            evidence.seen.into_inner().unwrap(),
            HashSet::from([
                ("unknown", "failed"),
                ("production", "transport-failed"),
                ("sandbox", "topic-rejected"),
            ])
        );
    }
}
