import UIKit
import UserNotifications

extension AppSession {
    func ownsPushRegistration(_ registration: PushRegistrationRecovery) -> Bool {
        pushRegistration === registration && configuration != nil && phase == .ready && !demoMode
    }

    func canRegisterPush(_ registration: PushRegistrationRecovery) -> Bool {
        ownsPushRegistration(registration) && !isInBackground
    }

    func resumePushRegistration(_ registration: PushRegistrationRecovery) async {
        guard canRegisterPush(registration) else { return }
        if registration.savedToken != nil && !UIApplication.shared.isRegisteredForRemoteNotifications {
            registration.retry()
        }
        await registration.resume(
            eligible: { self.canRegisterPush(registration) },
            permission: Self.notificationsAllowed,
            requestToken: { PushTokenRequests.shared.request(for: registration) }
        )
    }

    static func notificationsAllowed() async -> Bool {
        let status = await UNUserNotificationCenter.current().notificationSettings().authorizationStatus
        return status == .authorized || status == .provisional || status == .ephemeral
    }

    func pushClient(for registration: PushRegistrationRecovery) async throws -> APIClient {
        guard canRegisterPush(registration), let configuration else { throw CancellationError() }
        return try await api.pushClient(for: configuration) { [weak self] in
            self?.canRegisterPush(registration) == true
        }
    }
}

extension PushTokenRequests {
    static let shared = PushTokenRequests { UIApplication.shared.registerForRemoteNotifications() }

    @discardableResult
    func finish(session: AppSession?, failed: Bool) -> Bool {
        complete(current: session?.pushRegistration, failed: failed) { waiting in
            // The user may have changed permissions while we waited.
            Task { await session?.resumePushRegistration(waiting) }
        }
    }
}

/// UIKit returns no request identifier. Keep a single outstanding request
/// and let a replacement connection ask for its own token after the old
/// callback arrives. Never attribute an old failure to the new connection.
@MainActor
final class PushTokenRequests {
    private let start: () -> Void
    private var pending: PushRegistrationRecovery?
    private weak var waiting: PushRegistrationRecovery?

    init(start: @escaping () -> Void) {
        self.start = start
    }

    func request(for registration: PushRegistrationRecovery) {
        if let pending {
            if pending !== registration { waiting = registration }
            return
        }
        pending = registration
        start()
    }

    func complete(
        current: PushRegistrationRecovery?, failed: Bool,
        resume: (PushRegistrationRecovery) -> Void
    ) -> Bool {
        let owner = pending
        pending = nil
        let queued = waiting
        waiting = nil
        if let current, queued === current { resume(current) }
        if failed {
            if let owner, owner === current { owner.retry() }
            return false
        }
        // APNs can also rotate the device token without a pending request.
        return owner == nil || owner === current
    }
}

/// One per server connection. A foreground check can request a new system
/// token, but never asks the user for permission or sends a test alert.
@MainActor
final class PushRegistrationRecovery {
    private var checking = false
    private var allowed = false
    private(set) var savedToken: String?
    private var sending: String?
    private var next: String?
    private var invalidatedDuringUpload = false

    var isUploading: Bool { sending != nil }

    func resume(
        eligible: () -> Bool,
        permission: @MainActor () async -> Bool,
        requestToken: () -> Void
    ) async {
        guard !checking, savedToken == nil, sending == nil, eligible() else { return }
        checking = true
        defer { checking = false }
        let granted = await permission()
        guard eligible(), !Task.isCancelled, savedToken == nil, sending == nil else { return }
        allowed = granted
        if granted { requestToken() }
    }

    func retry(permissionConfirmed: Bool = false) {
        savedToken = nil
        if permissionConfirmed { allowed = true }
        if sending != nil { invalidatedDuringUpload = true }
    }

    // Keep the newest token if APNs rotates it during an older PUT. Never
    // let the older request finish last and overwrite a newer registration.
    func received(
        _ token: String,
        eligible: () -> Bool,
        permission: @MainActor () async -> Bool,
        upload: @MainActor (String) async -> Bool
    ) async {
        guard allowed else { return }
        if let sending {
            next = sending == token && !invalidatedDuringUpload ? nil : token
            return
        }
        guard token != savedToken else { return }
        savedToken = nil
        sending = token
        defer {
            sending = nil
            next = nil
        }
        while let current = sending {
            guard eligible(), !Task.isCancelled else { return }
            invalidatedDuringUpload = false
            // A token can rotate after the user disabled notifications.
            // Recheck on changes only, including a token queued during a PUT.
            let granted = await permission()
            guard eligible(), !Task.isCancelled else { return }
            allowed = granted
            guard granted else { return }
            let succeeded = await upload(current)
            // The result belongs to this connection, even if the app moved
            // to the background. Recheck eligibility before the next PUT.
            sending = next
            next = nil
            if sending == nil, succeeded, !invalidatedDuringUpload { savedToken = current }
        }
    }
}
