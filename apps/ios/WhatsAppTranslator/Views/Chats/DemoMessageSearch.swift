import Foundation

/// The demo uses only its small in-memory conversations. It must never contact a server.
struct DemoMessageSearch: SavedMessageSource {
    let messages: [String: [ChatMessage]]

    private func line(_ message: ChatMessage) -> SavedMessageContext.Line {
        let text = [message.originalText, message.content?.body, message.content?.caption]
            .compactMap { $0 }.first { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        return .init(messageId: message.id, timestamp: message.timestamp, editedAtMs: message.content?.editedAtMS,
                     isFromMe: message.isFromMe, kind: message.normalizedContentType, originalText: text,
                     translatedText: message.translatedText, senderName: message.senderName)
    }

    private func visible(_ message: ChatMessage) -> Bool {
        !message.isReaction && message.normalizedContentType != "revoked"
    }

    func search(_ input: String, before cursor: SavedMessageCursor?) async throws -> SavedMessageResults {
        let ordered = messages.values.flatMap { $0 }.filter(visible).sorted { lhs, rhs in
            lhs.timestamp == rhs.timestamp ? lhs.id > rhs.id : lhs.timestamp > rhs.timestamp
        }
        var matches: [SavedMessageResults.Match] = []
        for message in ordered {
            if let cursor, message.timestamp > cursor.timestamp ||
                (message.timestamp == cursor.timestamp && message.id >= (cursor.messageId ?? "")) { continue }
            let row = line(message)
            let caption = ["image", "video", "document"].contains(row.kind)
            let fields: [(String?, SavedMessageResults.Match.Source)] = [
                (row.originalText, caption ? .caption : .original),
                (row.translatedText, caption ? .translatedCaption : .translation)
            ]
            guard let (text, source) = fields.first(where: { $0.0?.localizedCaseInsensitiveContains(input) == true }),
                  let text else { continue }
            if matches.count == 20, let last = matches.last {
                return .init(matches: matches, nextCursor: .init(timestamp: last.timestamp, messageId: last.messageId, boundary: nil))
            }
            matches.append(.init(contactId: message.contactId, messageId: row.messageId, timestamp: row.timestamp,
                                 editedAtMs: row.editedAtMs, excerpt: text, source: source))
        }
        return .init(matches: matches, nextCursor: nil)
    }

    func context(for match: SavedMessageResults.Match, query: String) async throws -> SavedMessageContext {
        let rows = (messages[match.contactId] ?? []).filter(visible).sorted { $0.timestamp < $1.timestamp }
        guard let index = rows.firstIndex(where: {
            $0.id == match.messageId && $0.timestamp == match.timestamp && $0.content?.editedAtMS == match.editedAtMs
        }) else { throw SavedMessageReader.Failure.messageChanged }
        let start = max(0, index - 6)
        let end = min(rows.count, index + 7)
        return .init(contactId: match.contactId, messageId: match.messageId, messages: rows[start..<end].map(line),
                     earlierIncomplete: start > 0, laterIncomplete: end < rows.count)
    }
}
