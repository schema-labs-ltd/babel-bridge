import Foundation
import Observation
import OSLog
import UniformTypeIdentifiers

/// One suggestion belongs to one uninterrupted edit of the composer.
/// A cancelled request can still return a value (or an error) after another reply starts.
struct PendingAIReply {
    private var task: Task<Void, Never>?

    mutating func cancel() {
        task?.cancel()
        task = nil
    }

    @MainActor
    @discardableResult
    mutating func start(
        to message: ChatMessage, in session: AppSession,
        source: @escaping @MainActor () -> ChatMessage?,
        generate: @escaping @MainActor (ChatMessage) async throws -> String?,
        apply: @escaping @MainActor (String) -> Void
    ) -> Task<Void, Never> {
        cancel()
        let epoch = session.topicAccountEpoch
        let tab = session.mainTab
        let request = Task { @MainActor in
            @MainActor func isCurrent() -> Bool {
                guard !Task.isCancelled, session.topicAccountEpoch == epoch, session.phase == .ready,
                      session.mainTab == tab, !session.requiresWhatsAppLink,
                      tab != .chats || session.selectedContactID == message.contactId,
                      !session.sendingContactIDs.contains(message.contactId),
                      let live = source() else { return false }
                // Delivery, translation and reaction changes do not invalidate the quoted text.
                return live.id == message.id && live.contactId == message.contactId && live.canGenerateAIReply
                    && live.timestamp == message.timestamp && live.senderJID == message.senderJID
                    && live.editRevision == message.editRevision && live.contentText == message.contentText
                    && live.contentType == message.contentType && live.originalText == message.originalText
            }
            // Retrying the same message may overtake an earlier request that hasn't unwound.
            // Don't take the busy state away from a translation or reaction.
            guard isCurrent(), session.aiReplyOwners[message.id] != nil ||
                    !session.activeMessageActionIDs.contains(message.id) else { return }
            let owner = UUID()
            session.aiReplyOwners[message.id] = owner
            session.activeMessageActionIDs.insert(message.id)
            defer {
                if session.aiReplyOwners[message.id] == owner {
                    session.aiReplyOwners[message.id] = nil
                    session.activeMessageActionIDs.remove(message.id)
                }
            }
            do {
                guard let suggestion = try await generate(message), isCurrent(),
                      session.aiReplyOwners[message.id] == owner else { return }
                apply(suggestion)
            } catch {
                guard isCurrent(), session.aiReplyOwners[message.id] == owner,
                      !AppSession.isExpectedCancellation(error) else { return }
                session.presentError("Couldn’t generate an AI reply", error)
            }
        }
        task = request
        return request
    }
}

extension AppSession {
    func translate(_ message: ChatMessage) async {
        guard message.canTranslate, activeMessageActionIDs.insert(message.id).inserted else { return }
        defer { activeMessageActionIDs.remove(message.id) }
        if demoMode {
            replaceMessage(message.id, in: message.contactId) { current in
                ChatMessage.demoTranslated(from: current)
            }
            return
        }
        do {
            let result = try await api.translate(message)
            guard result.success else { throw APIError.server(result.error ?? "Translation failed.") }
            await loadMessages(for: message.contactId)
        } catch {
            presentError("Couldn’t translate message", error)
        }
    }

    func generateAIReply(to message: ChatMessage) async throws -> String? {
        guard message.canGenerateAIReply else { return nil }
        if demoMode { return "Sounds good — I’ll let you know when I’m leaving." }
        let result = try await api.generateAIReply(to: message)
        guard result.success, let reply = result.replyText?.trimmingCharacters(in: .whitespacesAndNewlines), !reply.isEmpty else {
            throw APIError.server(result.error ?? "AI reply was empty.")
        }
        return reply
    }

    func react(to message: ChatMessage, emoji: String) async {
        guard !activeMessageActionIDs.contains(message.id) else { return }
        activeMessageActionIDs.insert(message.id)
        defer { activeMessageActionIDs.remove(message.id) }
        if demoMode {
            applyConfirmedReaction(to: message, emoji: emoji)
            return
        }
        do {
            let confirmed = try await api.react(to: message, emoji: emoji, senderJID: message.isFromMe ? ownSenderJID : message.senderJID)
            if let confirmed { handle(.reaction(confirmed)) }
            else { applyConfirmedReaction(to: message, emoji: emoji) }
        } catch {
            presentError("Couldn’t react to message", error)
        }
    }

    // Older servers return success without an event. Apply that confirmed choice
    // locally too; don't rely on an unrelated later refresh or WhatsApp echo.
    private func applyConfirmedReaction(to message: ChatMessage, emoji: String) {
        let reaction = ChatMessage(
            id: "confirmed-reaction-\(UUID().uuidString)", contactId: message.contactId,
            timestamp: Int64(Date().timeIntervalSince1970 * 1_000), isFromMe: true, isForwarded: false,
            senderName: nil, senderPhone: nil, contactName: message.contactName, contactPhone: message.contactPhone,
            chatType: message.chatType, contentType: "Reaction",
            content: MessageContent(type: "reaction", body: nil, emoji: emoji, targetMessageId: message.id, showTranslatedPrimary: nil, replyContext: nil),
            originalText: nil, translatedText: nil, sourceLanguage: nil, isTranslated: false
        )
        handle(.reaction(reaction))
    }
}
