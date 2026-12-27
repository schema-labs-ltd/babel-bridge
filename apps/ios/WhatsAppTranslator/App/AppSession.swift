import Foundation
import Observation
import OSLog
import UniformTypeIdentifiers

@MainActor
@Observable
final class AppSession {
    enum Phase: Equatable {
        case restoring
        case needsConfiguration
        case connecting
        case ready
    }

    var phase: Phase = .restoring
    var configuration: ServerConfiguration?
    #if os(iOS)
    @ObservationIgnored var pushRegistration: PushRegistrationRecovery?
    #endif
    var backendStatus = BackendStatus(connected: false, phone: nil, name: nil)
    var whatsAppQRCode: String?
    var whatsAppLinkError: String?
    var connectionRevision = UUID()
    var requiresWhatsAppLink: Bool {
        !backendStatus.connected && (backendStatus.connectionState == "linking_required" || whatsAppQRCode != nil)
    }
    var contacts: [Contact] = []
    var avatarURLs: [String: URL] = [:]
    enum MainTab { case messages, chats }
    var mainTab: MainTab = .messages
    var feedByID: [String: ChatMessage] = [:]
    var feedHasMore = false
    var feedHasLoaded = false
    var feedLoading = false
    var feedError: String?
    var feedCursor: ChatMessage?
    var feedGeneration = UUID()
    var feedEventsDuringLoad: Set<String> = []
    var messages: [String: [ChatMessage]] = [:]
    var topicCatalog = TopicCatalog.empty
    var topicPages: [String: TopicPage] = [:]
    var topicLoading: Set<String> = []
    var topicCatalogError: String?
    var topicCatalogRequest = UUID()
    var topicAccountEpoch = UUID()
    var topicRevision = UUID()
    var topicReloadAfterLoad: Set<String> = []
    var demoTopicCatalog = TopicCatalog.empty
    var demoTopicPages: [String: TopicPage] = [:]

    var messageTopicStates: [String: MessageTopic] = [:]
    var messageTopicRequests: [String: UUID] = [:]
    var messageTopicFailures: Set<String> = []

    struct ReactionTarget: Hashable {
        let contactID: String
        let messageID: String
    }
    // Keep removals too: an older page or replay must not restore an old emoji.
    var reactionEvents: [ReactionTarget: [String: MessageReactionState]] = [:]

    var messageHistoryHasMore: [String: Bool] = [:]
    var selectedContactID: String?
    var searchText = ""
    var errorTitle = "Something went wrong"
    var errorMessage: String?
    var isRefreshing = false
    var sendingContactIDs: Set<String> = []
    /// Text messages shown in their chat while they send, keyed by their local ID.
    var pendingSends: [String: PendingSend] = [:]
    @ObservationIgnored var sendQueues: [String: Task<Void, Never>] = [:]
    /// Demo sends fail, to show the resend button.
    var demoSendsFail = ProcessInfo.processInfo.arguments.contains("-demoSendFails")
    var photoSendProgress: [String: PhotoSendProgress] = [:]
    var voicePreferenceRevision = 0
    var messageToneRevision = 0
    var demoGlobalTone = MessageTone.default
    var demoConversationTones: [String: MessageTone] = [:]
    var voiceReadyIDs: Set<String> = []
    var activeMessageActionIDs: Set<String> = []
    @ObservationIgnored var aiReplyOwners: [String: UUID] = [:]
    var messageImages: [String: PlatformImage] = [:]
    var messageMediaURLs: [String: URL] = [:]
    /// Sizes of photos and stickers seen before, for messages the server sent without dimensions.
    var rememberedImageSizes: [String: CGSize] = [:]
    var mediaLoadingIDs: Set<String> = []
    var mediaErrorIDs: Set<String> = []
    /// SHA-256 of each loaded sticker's file, so the tray lists a sticker sent many times once.
    var stickerDigests: [String: String] = [:]
    var loadingCompleteHistoryContactIDs: Set<String> = []
    var linkPreviews: [URL: LinkPreview] = [:]

    let draftStore: DraftStore
    let preferences: AppPreferencesStore
    let appIcons = AppIconController()
    var readReceiptCovers: Set<UUID> = []
    // Each Mac window can have its own read-only saved search sheet.
    @ObservationIgnored var savedSearchObservers: [UUID: (String?) -> Void] = [:]
    var viewedReceiptMessageIDs: Set<String> = []
    /// Messages that arrived over the live connection, per chat, so a conversation can tell them
    /// from history pages and refreshes whatever their timestamps.
    var liveArrivals: [String: LiveArrivals] = [:]
    var typing = TypingIndicators()
    var pendingReadReceipts: [String: Set<String>] = [:]
    var readReceiptTask: Task<Void, Never>?

    let api: APIClient
    let credentials: CredentialStore
    let cache: ChatCacheStore
    let mediaCache: MediaCacheStore
    let demoMode: Bool
    var liveUpdatesReconnecting = false
    /// The iOS app is in the background, where it holds no live socket (see `enteredBackground`).
    var isInBackground = false
    /// The live socket was closed for the background. Unlike `liveUpdatesReconnecting`, no late
    /// live event can clear it, so becoming active always reconnects.
    var liveClosedForBackground = false
    /// The Mac app's activation observers, kept for the app's lifetime rather than a window's.
    var activationObservers: [any NSObjectProtocol] = []
    /// True only once a reconnect has lasted longer than `connectingIndicatorDelay`,
    /// so the routine reconnect after the app returns to the foreground stays silent.
    var showsConnectingIndicator = false
    var connectingIndicatorTask: Task<Void, Never>?
    /// Returning to the foreground drops the suspended socket, and the reconnect that follows
    /// normally finishes well inside this window, so the indicator never shows for it.
    var connectingIndicatorDelay: Duration = .seconds(4)
    var recoveryTask: Task<Void, Never>?
    var recoveryNeedsAnotherPass = false
    let demoConversationMode: Bool
    var avatarRequests: Set<String> = []
    /// Contacts whose profile picture was checked with the server since launch.
    var refreshedAvatarIDs: Set<String> = []
    var mediaRequests: Set<String> = []
    static let maximumGalleryThumbnailRequests = 4
    var activeGalleryThumbnailRequests = 0
    var galleryThumbnailWaiters: [CheckedContinuation<Void, Never>] = []
    var galleryDemoMessages: [ChatMessage] = []
    var linkPreviewRequests: Set<URL> = []
    var isConnecting = false

    init(
        api: APIClient = APIClient(),
        credentials: CredentialStore = CredentialStore(),
        cache: ChatCacheStore = .shared,
        mediaCache: MediaCacheStore = .shared,
        draftStore: DraftStore = DraftStore(),
        preferences: AppPreferencesStore = AppPreferencesStore(),
        demoMode: Bool = ProcessInfo.processInfo.arguments.contains("-demo")
    ) {
        self.api = api
        self.credentials = credentials
        self.cache = cache
        self.mediaCache = mediaCache
        self.draftStore = draftStore
        self.preferences = preferences
        self.demoMode = demoMode
        self.demoConversationMode = ProcessInfo.processInfo.arguments.contains("-demoConversation")
    }

    var filteredContacts: [Contact] {
        let query = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        let ordered = Self.orderedContacts(contacts.filter(\.showsInChatList))
        guard !query.isEmpty else { return ordered }
        return ordered.filter {
            displayName(for: $0).localizedCaseInsensitiveContains(query)
                || ($0.lastMessagePreview?.localizedCaseInsensitiveContains(query) ?? false)
        }
    }

    var updatesContact: Contact? {
        contacts.first(where: \.showsAsUpdatesToolbarItem)
    }

    static func orderedContacts(_ contacts: [Contact]) -> [Contact] {
        contacts.sorted { first, second in
            switch (first.pinnedAt, second.pinnedAt) {
            case let (firstPinned?, secondPinned?):
                if firstPinned != secondPinned { return firstPinned < secondPinned }
            case (.some, .none):
                return true
            case (.none, .some):
                return false
            case (.none, .none):
                break
            }
            if first.lastMessageTime != second.lastMessageTime {
                return first.lastMessageTime > second.lastMessageTime
            }
            return first.id < second.id
        }
    }

    func displayName(for contact: Contact) -> String {
        if contact.isUpdates { return contact.displayName }
        return preferences.nickname(for: contact.id) ?? contact.displayName
    }

    func localTimeDescription(for contactID: String) -> String? {
        guard let identifier = preferences.conversationPreferences(for: contactID).timezoneIdentifier,
              let timezone = TimeZone(identifier: identifier) else { return nil }
        var format = Date.FormatStyle(date: .omitted, time: .shortened)
        format.timeZone = timezone
        let city = identifier.split(separator: "/").last?.replacingOccurrences(of: "_", with: " ") ?? identifier
        return "\(Date().formatted(format)) in \(city)"
    }

    func replyTarget(for message: ChatMessage) -> MessageReplyTarget {
        let target = message.replyTarget
        guard message.isFromMe, let senderJID = ownSenderJID else { return target }
        return MessageReplyTarget(
            messageID: target.messageID,
            senderJID: senderJID,
            senderName: target.senderName,
            text: target.text
        )
    }

    /// Delays between quiet retries when a refresh hits a dropped or unavailable connection.
    var transientRefreshRetryDelays: [Duration] = [.seconds(1), .seconds(3)]

    var savedConversationSettings: [String: ConversationSettings] = [:]
    var conversationSettingsRevision = 0

    func presentError(_ title: String, _ error: Error) {
        AppLog.ui.error("\(title, privacy: .public): \(AppLog.kind(of: error), privacy: .public) \(error.localizedDescription)")
        showError(title, error.localizedDescription)
    }

    func presentError(_ title: String, _ message: String) {
        AppLog.ui.error("\(title, privacy: .public): \(message)")
        showError(title, message)
    }

    private func showError(_ title: String, _ message: String) {
        errorTitle = title
        errorMessage = message
    }

    nonisolated static func isExpectedCancellation(_ error: Error) -> Bool {
        if error is CancellationError {
            return true
        }
        let error = error as NSError
        if error.domain == NSURLErrorDomain, error.code == URLError.cancelled.rawValue {
            return true
        }
        guard let underlying = error.userInfo[NSUnderlyingErrorKey] as? Error else {
            return false
        }
        return isExpectedCancellation(underlying)
    }

    /// Network failures that usually clear up by themselves, such as a connection dropped
    /// while the device was locked or a request made before the network came back.
    nonisolated static func isTransientNetworkError(_ error: Error) -> Bool {
        let error = error as NSError
        if error.domain == NSURLErrorDomain {
            let transient: Set<URLError.Code> = [
                .networkConnectionLost, .notConnectedToInternet, .timedOut,
                .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed,
                .dataNotAllowed, .internationalRoamingOff, .callIsActive,
                .backgroundSessionWasDisconnected,
            ]
            if transient.contains(URLError.Code(rawValue: error.code)) { return true }
        }
        guard let underlying = error.userInfo[NSUnderlyingErrorKey] as? Error else {
            return false
        }
        return isTransientNetworkError(underlying)
    }

}

