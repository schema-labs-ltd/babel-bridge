import Intents
import OSLog
import SwiftUI
import UserNotifications

enum MessagingNotificationContract {
    static let categoryIdentifier = "MESSAGE_CATEGORY"
    static let replyActionIdentifier = "REPLY_ACTION"

    static var category: UNNotificationCategory {
        let reply = UNTextInputNotificationAction(
            identifier: replyActionIdentifier,
            title: "Reply",
            options: [],
            textInputButtonTitle: "Send",
            textInputPlaceholder: "Reply…"
        )
        return UNNotificationCategory(
            identifier: categoryIdentifier,
            actions: [reply],
            intentIdentifiers: [INSearchForMessagesIntentIdentifier],
            options: [
                .allowInCarPlay,
                .allowAnnouncement,
                .hiddenPreviewsShowTitle,
                .hiddenPreviewsShowSubtitle,
            ]
        )
    }
}

@MainActor
enum MessagingNotificationAuthorization {
    static let options: UNAuthorizationOptions = [.alert, .sound, .badge, .announcement, .carPlay]

    static func authorize(
        status: UNAuthorizationStatus,
        request: (UNAuthorizationOptions) async throws -> Bool
    ) async -> Bool {
        switch status {
        case .notDetermined:
            do {
                return try await request(options)
            } catch {
                // CarPlay needs a managed entitlement. Keep standard alerts available
                // if the system rejects the additional option before approval.
                return (try? await request(options.subtracting(.carPlay))) == true
            }
        case .authorized:
            // Re-request the full set on upgrades, so existing installs also opt into
            // CarPlay. iOS retains the user's choices without repeating the prompt.
            // An optional permission failure must not break existing phone/Watch push.
            _ = try? await request(options)
            return true
        case .provisional:
            _ = try? await request(options.union(.provisional))
            return true
        case .ephemeral:
            return true
        case .denied:
            return false
        @unknown default:
            return false
        }
    }
}

struct MessagingNotificationRouting: Sendable {
    let contactID: String
    let messageID: String?
    let senderName: String?
    let conversationName: String?
    let isGroup: Bool

    init?(userInfo: [AnyHashable: Any]) {
        guard let contactID = userInfo["contactId"] as? String,
              !contactID.isEmpty else { return nil }
        self.contactID = contactID
        messageID = userInfo["messageId"] as? String
        senderName = userInfo["senderName"] as? String
        conversationName = userInfo["conversationName"] as? String
        isGroup = (userInfo["chatType"] as? String) == "group" || contactID.contains("@g.us")
    }
}

struct DeliveredMessagingNotification: Equatable, Sendable {
    let identifier: String
    let contactID: String
}

enum MessagingNotificationReadState {
    static func identifiersToRemove(
        for contactID: String,
        from notifications: [DeliveredMessagingNotification]
    ) -> [String] {
        notifications.compactMap { notification in
            notification.contactID == contactID ? notification.identifier : nil
        }
    }
}

enum DeviceNotificationTest: Equatable {
    case accepted, permission, registering, rejected, disabled, providerFailed, unavailable

    var message: String {
        switch self {
        case .accepted:
            "Apple accepted the test. If you don’t see it, check Notification Centre and Focus settings."
        case .permission:
            "Allow notifications for Babel Bridge in Settings, then try again."
        case .registering:
            "Requesting a new registration for this device. Try again in a moment."
        case .rejected:
            "Apple rejected this device’s registration. Trying to register again. If this continues, check the server’s push settings."
        case .disabled:
            "Push notifications aren’t set up on this server. Check the Apple push settings on the server."
        case .providerFailed:
            "The server couldn’t confirm the test with Apple. Check the server’s Apple push credentials and connection."
        case .unavailable:
            "Couldn’t confirm the test. Check your connection and make sure the server supports testing one device."
        }
    }
}

@MainActor
final class DeviceNotificationTester {
    private var checking = false

    func run(
        prepare: @MainActor () async -> (UNAuthorizationStatus, PushDeviceRegistration?)?,
        registering: () -> Bool = { false },
        refresh: () -> Void,
        send: @MainActor (PushDeviceRegistration) async throws -> Bool
    ) async -> DeviceNotificationTest {
        guard !checking else { return .unavailable }
        checking = true
        defer { checking = false }
        guard let (status, registration) = await prepare() else { return .unavailable }
        guard status == .authorized || status == .provisional || status == .ephemeral else {
            return .permission
        }
        guard let registration else {
            if !registering() { refresh() }
            return .registering
        }
        do {
            return try await send(registration) ? .accepted : .unavailable
        } catch APIError.server("push_disabled") {
            return .disabled
        } catch APIError.server("push_not_registered") {
            refresh()
            return .registering
        } catch APIError.server("push_device_rejected") {
            refresh()
            return .rejected
        } catch APIError.server("push_provider_failed") {
            return .providerFailed
        } catch {
            // An older server or a proxy can return arbitrary response text.
            return .unavailable
        }
    }
}

private final class NotificationCompletion: @unchecked Sendable {
    private let handler: () -> Void

    init(_ handler: @escaping () -> Void) {
        self.handler = handler
    }

    func finish() {
        handler()
    }
}

@MainActor
final class PushNotificationCoordinator {
    static let shared = PushNotificationCoordinator()

    private weak var session: AppSession?
    private var pendingContactID: String?
    private let installationIDKey = "push-notification-installation-id"
    private let tester = DeviceNotificationTester()

    private init() {}

    func activate(for session: AppSession) async {
        self.session = session
        let registration = PushRegistrationRecovery()
        session.pushRegistration = registration
        registerMessagingCategory()
        requestSiriAuthorizationIfNeeded()

        if let pendingContactID {
            self.pendingContactID = nil
            session.openConversation(fromNotification: pendingContactID)
        }

        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        let authorized = await MessagingNotificationAuthorization.authorize(
            status: settings.authorizationStatus
        ) { options in
            try await center.requestAuthorization(options: options)
        }

        await registration.resume(
            eligible: { session.canRegisterPush(registration) },
            permission: { authorized },
            requestToken: { PushTokenRequests.shared.request(for: registration) }
        )
    }

    func registerMessagingCategory() {
        UNUserNotificationCenter.current().setNotificationCategories([
            MessagingNotificationContract.category,
        ])
    }

    private func requestSiriAuthorizationIfNeeded() {
        guard INPreferences.siriAuthorizationStatus() == .notDetermined else { return }
        INPreferences.requestSiriAuthorization { _ in }
    }

    func received(deviceToken data: Data) {
        guard PushTokenRequests.shared.finish(session: session, failed: false),
              let registration = session?.pushRegistration else { return }
        let token = data.map { String(format: "%02x", $0) }.joined()
        Task { await registerToken(token, for: registration) }
    }

    func failedToRegister(error: Error) {
        PushTokenRequests.shared.finish(session: session, failed: true)
        AppLog.push.error("APNs registration failed: \(AppLog.kind(of: error), privacy: .public)")
    }

    func testNotifications(for session: AppSession) async -> DeviceNotificationTest {
        guard let owner = session.pushRegistration, session.canRegisterPush(owner) else {
            return .unavailable
        }
        return await tester.run(
            prepare: {
                let settings = await UNUserNotificationCenter.current().notificationSettings()
                guard self.session === session, session.canRegisterPush(owner) else { return nil }
                let token = UIApplication.shared.isRegisteredForRemoteNotifications ? owner.savedToken : nil
                let registration = token.map {
                    PushDeviceRegistration(installationId: self.installationID, token: $0, environment: Self.environment)
                }
                return (settings.authorizationStatus, registration)
            },
            registering: { owner.isUploading && UIApplication.shared.isRegisteredForRemoteNotifications },
            refresh: {
                guard self.session === session, session.ownsPushRegistration(owner) else { return }
                owner.retry(permissionConfirmed: true)
                if session.canRegisterPush(owner) {
                    PushTokenRequests.shared.request(for: owner)
                }
            },
            send: { device in
                let client = try await session.pushClient(for: owner)
                return try await client.testPushOnDevice(device)
            }
        )
    }

    func openNotification(contactID: String) {
        if let session {
            session.openConversation(fromNotification: contactID)
        } else {
            pendingContactID = contactID
        }
    }

    func backgroundCacheDidRefresh() async {
        _ = await session?.restoreCachedState()
    }

    func markConversationRead(contactID: String, badgeCount: Int) async {
        let center = UNUserNotificationCenter.current()
        let delivered = await center.deliveredNotifications()
        let messagingNotifications = delivered.compactMap { notification -> DeliveredMessagingNotification? in
            guard let routing = MessagingNotificationRouting(
                userInfo: notification.request.content.userInfo
            ) else { return nil }
            return DeliveredMessagingNotification(
                identifier: notification.request.identifier,
                contactID: routing.contactID
            )
        }
        let identifiers = MessagingNotificationReadState.identifiersToRemove(
            for: contactID,
            from: messagingNotifications
        )
        if !identifiers.isEmpty {
            center.removeDeliveredNotifications(withIdentifiers: identifiers)
        }
        try? await center.setBadgeCount(max(0, badgeCount))
    }

    func reply(text: String, to contactID: String) async -> Bool {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return false }

        if let session {
            return await session.send(text: clean, to: contactID)
        }

        guard let configuration = CredentialStore().load() else { return false }
        let sessionConfiguration = URLSessionConfiguration.ephemeral
        sessionConfiguration.timeoutIntervalForRequest = 15
        sessionConfiguration.timeoutIntervalForResource = 30
        let api = APIClient(session: URLSession(configuration: sessionConfiguration))
        await api.configure(configuration)
        do {
            try await api.prepareAuthenticatedRequests()
            _ = try await api.send(contactID: contactID, text: clean)
            _ = await BackgroundMessageSynchronizer.shared.sync(contactID: contactID)
            return true
        } catch {
            AppLog.push.error("Notification reply failed: \(AppLog.kind(of: error), privacy: .public)")
            return false
        }
    }

    private func registerToken(_ token: String, for registration: PushRegistrationRecovery) async {
        guard let session else { return }
        await registration.received(
            token,
            eligible: { session.canRegisterPush(registration) },
            permission: AppSession.notificationsAllowed
        ) { token in
            await session.registerPushDevice(
                token: token, installationID: self.installationID, environment: Self.environment
            )
        }
    }

    private var installationID: String {
        let defaults = UserDefaults.standard
        if let existing = defaults.string(forKey: installationIDKey) {
            return existing
        }
        let created = UUID().uuidString
        defaults.set(created, forKey: installationIDKey)
        return created
    }

    private static var environment: String {
        #if DEBUG
        "sandbox"
        #else
        "production"
        #endif
    }
}

final class NotificationAppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    func application(
        _ application: UIApplication,
        handleEventsForBackgroundURLSession identifier: String,
        completionHandler: @escaping () -> Void
    ) {
        guard identifier == "com.vultuk.whatsapptranslator.photo-uploads-v2" else {
            completionHandler()
            return
        }
        BackgroundPhotoUploadSession.shared.reconnect(completionHandler: completionHandler)
    }
    @MainActor
    func application(
        _ application: UIApplication,
        didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
    ) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        WatchPhoneCoordinator.shared.start()
        BackgroundPhotoUploadSession.cancelLegacyMonolithicUploads()
        PushNotificationCoordinator.shared.registerMessagingCategory()
        #if DEBUG
        if ProcessInfo.processInfo.arguments.contains("-demoNotification") {
            Task {
                let center = UNUserNotificationCenter.current()
                guard (try? await center.requestAuthorization(options: MessagingNotificationAuthorization.options)) == true else {
                    AppLog.push.notice("Notification preview requires notification permission in Settings.")
                    return
                }
                let content = UNMutableNotificationContent()
                content.title = "Alex"
                content.subtitle = "Family group"
                content.body = "It’s lovely to see everyone together!"
                content.sound = .default
                content.categoryIdentifier = MessagingNotificationContract.categoryIdentifier
                content.threadIdentifier = "notification-demo@g.us"
                content.userInfo = [
                    "contactId": "notification-demo@g.us", "messageId": "notification-demo",
                    "senderId": "447700900123", "senderName": "Alex",
                    "conversationName": "Family group", "chatType": "group", "recipientCount": 3,
                    "messageBody": content.body
                ]
                let displayed = NotificationMessagePresentation.messagingContent(content, avatarData: nil, donate: false)
                do {
                    try await center.add(UNNotificationRequest(
                        identifier: "translated-group-notification-preview", content: displayed,
                        trigger: UNTimeIntervalNotificationTrigger(timeInterval: 5, repeats: false)
                    ))
                    AppLog.push.notice("Translated group notification preview scheduled.")
                } catch {
                    AppLog.push.error("Notification preview failed: \(AppLog.kind(of: error), privacy: .public)")
                }
            }
        }
        #endif
        return true
    }

    @MainActor
    func application(
        _ application: UIApplication,
        didRegisterForRemoteNotificationsWithDeviceToken deviceToken: Data
    ) {
        PushNotificationCoordinator.shared.received(deviceToken: deviceToken)
    }

    @MainActor
    func application(
        _ application: UIApplication,
        didFailToRegisterForRemoteNotificationsWithError error: Error
    ) {
        PushNotificationCoordinator.shared.failedToRegister(error: error)
    }

    @MainActor
    func application(
        _ application: UIApplication,
        didReceiveRemoteNotification userInfo: [AnyHashable: Any],
        fetchCompletionHandler completionHandler: @escaping (UIBackgroundFetchResult) -> Void
    ) {
        guard let contactID = userInfo["contactId"] as? String else {
            completionHandler(.noData)
            return
        }

        Task {
            let outcome = await BackgroundMessageSynchronizer.shared.sync(contactID: contactID)
            switch outcome {
            case .newData:
                await PushNotificationCoordinator.shared.backgroundCacheDidRefresh()
                completionHandler(.newData)
            case .noData:
                await PushNotificationCoordinator.shared.backgroundCacheDidRefresh()
                completionHandler(.noData)
            case .failed:
                completionHandler(.failed)
            }
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        // A chat muted in the app only lands in Notification Centre while the app is open, without
        // a banner or sound, as WhatsApp does.
        let muted = Set(UserDefaults.standard.stringArray(forKey: AppPreferencesStore.mutedChatsDefaultsKey) ?? [])
        if let routing = MessagingNotificationRouting(userInfo: notification.request.content.userInfo),
           muted.contains(routing.contactID) {
            completionHandler([.list])
            return
        }
        completionHandler([.banner, .list, .sound, .badge])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        guard let routing = MessagingNotificationRouting(
            userInfo: response.notification.request.content.userInfo
        ) else {
            completionHandler()
            return
        }

        if response.actionIdentifier == MessagingNotificationContract.replyActionIdentifier,
           let reply = response as? UNTextInputNotificationResponse {
            let replyText = reply.userText
            let completion = NotificationCompletion(completionHandler)
            Task { @MainActor in
                _ = await PushNotificationCoordinator.shared.reply(
                    text: replyText,
                    to: routing.contactID
                )
                completion.finish()
            }
            return
        }

        Task { @MainActor in
            PushNotificationCoordinator.shared.openNotification(contactID: routing.contactID)
        }
        completionHandler()
    }
}
