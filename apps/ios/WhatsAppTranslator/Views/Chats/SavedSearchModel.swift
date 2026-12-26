import Foundation
import Observation

protocol SavedMessageSource: Sendable {
    func search(_ input: String, before cursor: SavedMessageCursor?) async throws -> SavedMessageResults
    func context(for match: SavedMessageResults.Match, query: String) async throws -> SavedMessageContext
}

extension SavedMessageReader: SavedMessageSource {}

/// Owned by one search sheet. Neither the query nor the preview enters chat history.
@MainActor @Observable
final class SavedSearchModel: Identifiable {
    typealias Match = SavedMessageResults.Match
    typealias Source = @MainActor () async throws -> any SavedMessageSource
    nonisolated let id = UUID()
    private let session: AppSession
    private let isCurrent: SavedMessageReader.IsCurrent
    private let source: Source
    private let origin: String?
    private(set) var query = ""
    private(set) var phrase = ""
    private(set) var matches: [Match] = []
    private(set) var selected: Match?
    private(set) var window: SavedMessageContext?
    private(set) var cursor: SavedMessageCursor?
    private(set) var failure: SavedMessageReader.Failure?
    private(set) var loading = false
    private(set) var changed = false
    @ObservationIgnored private var request: Task<Void, Never>?
    @ObservationIgnored private var generation = UUID()
    @ObservationIgnored private var edits: Set<String> = []

    init(session: AppSession, source: Source? = nil) {
        self.session = session
        origin = session.selectedContactID
        if session.demoMode {
            isCurrent = { session.demoMode && session.phase == .ready }
        } else if let server = session.configuration {
            isCurrent = session.savedMessageSession(for: server)
        } else {
            isCurrent = { false }
        }
        self.source = source ?? {
            if session.demoMode { return DemoMessageSearch(messages: session.messages) }
            return try await session.savedMessageReader()
        }
    }

    var active: Bool {
        isCurrent() && session.selectedContactID == origin && session.mainTab == .chats
    }

    // Look up each matching chat once per page, without resolving every
    // nickname in a large inbox or persisting names in the search state.
    private func listedContacts(for items: [Match]) -> [String: Contact] {
        var wanted = Set(items.map(\.contactId))
        guard !wanted.isEmpty else { return [:] }
        var found: [String: Contact] = [:]
        for contact in session.contacts where contact.showsInChatList {
            guard wanted.remove(contact.id) != nil else { continue }
            found[contact.id] = contact
            if wanted.isEmpty { break }
        }
        return found
    }

    var contacts: [String: String] {
        listedContacts(for: matches).mapValues { session.displayName(for: $0) }
    }

    func observeChanges() {
        session.savedSearchObservers[id] = { [weak self] in self?.invalidate($0) }
    }

    func close() {
        session.savedSearchObservers[id] = nil
        query = ""
        resetResults()
    }

    func edit(_ text: String) {
        // The field can write its current value again when Search dismisses
        // the keyboard. Only a real edit should retire the submitted search.
        guard text != query else { return }
        query = text
        resetResults()
    }

    func resetResults() {
        stop()
        phrase = ""
        matches = []
        cursor = nil
        selected = nil
        window = nil
        changed = false
    }

    func stop() {
        request?.cancel()
        request = nil
        generation = UUID()
        loading = false
        failure = nil
        edits.removeAll()
    }

    func back() {
        stop()
        selected = nil
        window = nil
    }

    @discardableResult
    func submit() -> Task<Void, Never>? {
        resetResults()
        do { phrase = try SavedMessageReader.phrase(query) }
        catch { failure = .invalidPhrase; return nil }
        return read()
    }

    @discardableResult
    func older() -> Task<Void, Never>? {
        guard cursor != nil, !loading, selected == nil else { return nil }
        return read()
    }

    @discardableResult
    func preview(_ match: Match) -> Task<Void, Never>? {
        guard active, !loading, selected == nil, let current = matches.first(where: {
            $0.contactId == match.contactId && $0.messageId == match.messageId &&
                $0.timestamp == match.timestamp && $0.editedAtMs == match.editedAtMs
        }), visible(current) else { return nil }
        selected = current
        return read()
    }

    @discardableResult
    func retry() -> Task<Void, Never>? {
        guard !loading, !query.isEmpty else { return nil }
        if changed || phrase.isEmpty { return submit() }
        return read()
    }

    private func visible(_ items: [Match]) -> [Match] {
        let listed = listedContacts(for: items)
        let hidden = session.preferences.hiddenMessageIDs
        return items.filter { listed[$0.contactId] != nil && !hidden.contains($0.messageId) }
    }

    private func visible(_ match: Match) -> Bool {
        !visible([match]).isEmpty
    }

    func mayOpen(_ hit: Match) -> Bool {
        active && selected?.messageId == hit.messageId && window?.contactId == hit.contactId && visible(hit)
    }

    private func read() -> Task<Void, Never>? {
        stop()
        guard active else { close(); return nil }
        let key = generation
        let target = selected
        let submittedPhrase = phrase
        let before = cursor
        loading = true
        let task = Task { [weak self, source] in
            do {
                let reader = try await source()
                guard self?.accepts(key) == true else { return }
                if let target {
                    let response = try await reader.context(for: target, query: submittedPhrase)
                    guard let self, accepts(key) else { return }
                    if !visible(target) || response.messages.contains(where: { edits.contains($0.messageId) }) {
                        markChanged()
                        return
                    }
                    let hidden = session.preferences.hiddenMessageIDs
                    window = SavedMessageContext(
                        contactId: response.contactId, messageId: response.messageId,
                        messages: response.messages.filter { !hidden.contains($0.messageId) },
                        earlierIncomplete: response.earlierIncomplete, laterIncomplete: response.laterIncomplete
                    )
                } else {
                    let response = try await reader.search(submittedPhrase, before: before)
                    guard let self, accepts(key) else { return }
                    let seen = Set(matches.map(\.messageId))
                    if response.matches.contains(where: { edits.contains($0.messageId) || seen.contains($0.messageId) }) {
                        markChanged()
                        return
                    }
                    matches.append(contentsOf: visible(response.matches))
                    cursor = response.nextCursor
                }
                self?.finish(key)
            } catch {
                guard let self, accepts(key) else { return }
                finish(key)
                let reason = error as? SavedMessageReader.Failure ?? .unavailable
                switch reason {
                case .messageChanged: markChanged()
                case .signInRequired:
                    self.query = ""
                    resetResults()
                    failure = reason
                default: failure = reason
                }
            }
        }
        request = task
        return task
    }

    private func accepts(_ key: UUID) -> Bool {
        guard generation == key, !Task.isCancelled else { return false }
        guard active else { close(); return false }
        return true
    }

    private func finish(_ key: UUID) {
        guard generation == key else { return }
        request = nil
        loading = false
        edits.removeAll()
    }

    func visibilityChanged() {
        guard active else { close(); return }
        if visible(matches).count != matches.count ||
            window?.messages.contains(where: { session.preferences.hiddenMessageIDs.contains($0.messageId) }) == true {
            markChanged()
        }
    }

    private func invalidate(_ messageID: String?) {
        guard !phrase.isEmpty else { return }
        guard let messageID else { markChanged(); return }
        if matches.contains(where: { $0.messageId == messageID }) ||
            window?.messages.contains(where: { $0.messageId == messageID }) == true {
            markChanged()
        } else if loading {
            // This ID may belong to the response that is currently in flight.
            edits.insert(messageID)
        }
    }

    private func markChanged() {
        resetResults()
        changed = true
    }
}
