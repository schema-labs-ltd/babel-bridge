//! Registered push notification devices.

use super::*;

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

    /// Recheck the destination and any queued message in one SQLite snapshot.
    /// Fixed test alerts have no queue row. A registration refresh for the
    /// same destination only changes the version used for rejection cleanup.
    pub fn can_send_push(&self, device: &PushDevice, message_id: Option<&str>) -> Result<bool> {
        let conn = self.conn.lock().unwrap();
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM push_devices
             WHERE installation_id = ?1 AND token = ?2 AND environment = ?3)
             AND (?4 IS NULL OR EXISTS(
                 SELECT 1 FROM pending_notifications n JOIN messages m ON m.id = n.message_id
                 WHERE n.message_id = ?4))",
            params![
                device.installation_id,
                device.token,
                device.environment,
                message_id
            ],
            |row| row.get(0),
        )?)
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
