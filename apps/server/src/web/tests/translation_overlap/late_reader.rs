use super::*;

#[derive(Copy, Clone, Debug, PartialEq)]
enum AfterSave {
    Unchanged,
    Edit,
    Delete,
    Replace,
    Disable,
    Reenable,
    Style,
    RestoreStyle,
}

#[tokio::test]
async fn late_reader_rechecks_its_source_without_replaying_the_completed_job() {
    for change in [
        AfterSave::Unchanged,
        AfterSave::Edit,
        AfterSave::Delete,
        AfterSave::Replace,
        AfterSave::Disable,
        AfterSave::Reenable,
        AfterSave::Style,
        AfterSave::RestoreStyle,
    ] {
        for worker in [false, true] {
            check_reader(change, worker).await;
        }
    }
}

async fn check_reader(change: AfterSave, worker: bool) {
    let f = Fixture::new(worker).await;
    let first = f.start(worker).await;
    let mut reader = Box::pin(request(f.state.clone(), false, ID, CHAT));
    assert!(futures::poll!(&mut reader).is_pending());
    f.provider.release.add_permits(1);
    first.await.unwrap();
    let store = &f.state.store;
    if worker {
        assert_eq!(store.ready_notification_ids().unwrap(), [ID]);
        store.finish_notification(ID).unwrap();
    }
    f.check_backoff(false);

    match change {
        AfterSave::Unchanged => {}
        AfterSave::Edit => {
            // Even an edit that keeps the same text is a new revision.
            let mut edit = feed_test_message(ID, CHAT, 2);
            edit.original_text = Some("hola".into());
            store.record_message_edit(&edit, 42).unwrap().unwrap();
        }
        AfterSave::Delete | AfterSave::Replace => {
            assert!(store.delete_message(ID).unwrap());
            if change == AfterSave::Replace {
                seed(store, true);
            }
        }
        AfterSave::Disable | AfterSave::Reenable => {
            settings(store, false, None);
            if change == AfterSave::Reenable {
                settings(store, true, None);
            }
        }
        AfterSave::Style | AfterSave::RestoreStyle => {
            settings(store, true, Some("formal"));
            if change == AfterSave::RestoreStyle {
                settings(store, true, None);
            }
        }
    }

    let replacement = store.claim_translation().unwrap();
    assert_eq!(
        replacement.is_some(),
        matches!(change, AfterSave::Edit | AfterSave::Replace)
    );
    let mut events = f.state.broadcast_tx.subscribe();
    let (status, body) = reader.await;
    if change == AfterSave::Unchanged {
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["translatedText"], "hello");
    } else {
        assert_eq!(status, StatusCode::CONFLICT, "{change:?}");
        assert!(body.get("translatedText").is_none());
    }
    if let Some(claim) = replacement {
        assert!(store.translation_input(&claim).unwrap().is_some());
    }
    assert!(matches!(
        events.try_recv(),
        Err(broadcast::error::TryRecvError::Empty)
    ));
    assert_eq!(f.provider.counts(), (1, 1));
    let usage = store.get_global_usage().unwrap();
    assert_eq!((usage.input_tokens, usage.output_tokens), (20, 4));
}
