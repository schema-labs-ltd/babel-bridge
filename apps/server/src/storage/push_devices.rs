//! Registered push notification devices.

use super::reliability::NOTIFICATION_READY;
use super::*;

pub enum QueuedPush {
    Send,
    Skip,
    Reload,
}

impl MessageStore {
    pub fn register_push_device(
        &self,
        installation_id: &str,
        token: &str,
        environment: &str,
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM push_devices WHERE installation_id = ?1 OR token = ?2",
            params![installation_id, token],
        )?;
        tx.execute(
            r#"
            INSERT INTO push_devices (token, installation_id, environment, updated_at, registration_version)
            VALUES (?1, ?2, ?3, ?4, ?5)
            "#,
            params![
                token,
                installation_id,
                environment,
                chrono::Utc::now().timestamp(),
                // Identical registrations can arrive in the same second.
                uuid::Uuid::new_v4().to_string()
            ],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Fixed test alerts have no queue row.
    pub fn is_push_device_registered(&self, device: &PushDevice) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM push_devices
             WHERE installation_id = ?1 AND token = ?2 AND environment = ?3)",
            params![device.installation_id, device.token, device.environment],
            |row| row.get(0),
        )?)
    }

    /// Check eligibility and reserve the installation in one transaction.
    /// Apple may have accepted an interrupted request. Record the attempt
    /// before handing it off so an edit or restart cannot duplicate it.
    pub fn claim_queued_push(
        &self,
        device: &PushDevice,
        message: &StoredMessage,
        reaction_target: Option<&StoredMessage>,
    ) -> Result<QueuedPush> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        let current = tx
            .query_row(
                &format!(
                    "SELECT m.content_json = ?5 AND m.translated_text IS ?6
                     AND m.original_text IS ?7 AND ({NOTIFICATION_READY})
                 FROM pending_notifications n JOIN messages m ON m.id=n.message_id
                 WHERE n.message_id=?4
                   AND EXISTS (SELECT 1 FROM push_devices
                       WHERE installation_id=?1 AND token=?2 AND environment=?3)
                   AND NOT EXISTS (SELECT 1 FROM json_each(n.attempted_installations)
                       WHERE value=?1)"
                ),
                params![
                    device.installation_id,
                    device.token,
                    device.environment,
                    message.id,
                    message.content_json,
                    message.translated_text,
                    message.original_text,
                ],
                |row| row.get::<_, bool>(0),
            )
            .optional()?;
        match current {
            None => return Ok(QueuedPush::Skip),
            Some(false) => return Ok(QueuedPush::Reload),
            Some(true) => {}
        }
        // A reaction preview also quotes the user's own message. An edit
        // or deletion of that message does not change the reaction row.
        if let Some(target) = reaction_target {
            let unchanged = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE id=?1 AND is_from_me=1
                    AND content_json=?2 AND translated_text IS ?3 AND original_text IS ?4)",
                params![
                    target.id,
                    target.content_json,
                    target.translated_text,
                    target.original_text
                ],
                |row| row.get::<_, bool>(0),
            )?;
            if !unchanged {
                return Ok(QueuedPush::Reload);
            }
        }
        let updated = tx.execute(
            "UPDATE pending_notifications SET attempted_installations =
             json_insert(attempted_installations, '$[#]', ?1) WHERE message_id=?2",
            params![device.installation_id, message.id],
        )?;
        anyhow::ensure!(updated == 1, "Could not reserve the notification");
        tx.commit()?;
        Ok(QueuedPush::Send)
    }

    pub fn list_push_registrations(&self) -> Result<Vec<PushRegistration>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT installation_id, token, environment, registration_version
             FROM push_devices ORDER BY installation_id",
        )?;
        let devices = stmt
            .query_map([], |row| {
                Ok(PushRegistration {
                    device: PushDevice {
                        installation_id: row.get(0)?,
                        token: row.get(1)?,
                        environment: row.get(2)?,
                    },
                    version: row.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(devices)
    }

    /// Only a rejection of the still-current registration invalidates it.
    /// SQLite IS also matches an unchanged pre-upgrade row with a null version.
    pub fn remove_rejected_registration(&self, registration: &PushRegistration) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        let device = &registration.device;
        Ok(conn.execute(
            "DELETE FROM push_devices
             WHERE token = ?1 AND installation_id = ?2 AND environment = ?3
             AND registration_version IS ?4",
            params![
                device.token,
                device.installation_id,
                device.environment,
                registration.version
            ],
        )? > 0)
    }

    pub fn delete_push_installation(&self, installation_id: &str) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.execute(
            "DELETE FROM push_devices WHERE installation_id = ?",
            params![installation_id],
        )? > 0)
    }
}
