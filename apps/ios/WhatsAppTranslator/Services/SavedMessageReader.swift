import Foundation

/// Reads only the two saved-message snapshots. No history load, delivery
/// work, preview fetches or cached messages are involved.
struct SavedMessageReader: Sendable {
    enum Failure: Error, Equatable {
        case invalidPhrase, unavailable, signInRequired, serverUpdateRequired, messageChanged, invalidResponse
    }

    typealias IsCurrent = @MainActor @Sendable () -> Bool
    typealias Load = @Sendable (URLRequest) async throws -> (Data, URLResponse)

    private let searchURL: URL
    private let contextURL: URL
    private let token: String?
    private let isCurrent: IsCurrent
    private let load: Load

    init(server: ServerConfiguration, token: String?, isCurrent: @escaping IsCurrent, load: @escaping Load) throws {
        guard let search = server.endpointURL(for: "/api/message-search"),
              let context = server.endpointURL(for: "/api/message-context") else { throw Failure.unavailable }
        searchURL = search
        contextURL = context
        self.token = token
        self.isCurrent = isCurrent
        self.load = load
    }

    static func phrase(_ input: String) throws -> String {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        // The server counts Unicode scalars, not Swift grapheme clusters.
        guard !trimmed.isEmpty, trimmed.unicodeScalars.count <= 120 else { throw Failure.invalidPhrase }
        return trimmed
    }

    func search(_ input: String, before cursor: SavedMessageCursor? = nil) async throws -> SavedMessageResults {
        let body = SavedMessageSearch(query: try Self.phrase(input), cursor: cursor)
        let page: SavedMessageResults = try await post(searchURL, body)
        try page.validate(after: cursor)
        return page
    }

    func context(for match: SavedMessageResults.Match, query: String) async throws -> SavedMessageContext {
        let target = SavedMessageTarget(contactId: match.contactId, messageId: match.messageId,
                                        timestamp: match.timestamp, editedAtMs: match.editedAtMs,
                                        query: try Self.phrase(query))
        let window: SavedMessageContext = try await post(contextURL, target)
        try window.validate(for: target)
        return window
    }

    private func checkSession() async throws {
        guard await isCurrent(), !Task.isCancelled else { throw CancellationError() }
    }

    private func post<Body: Encodable & Sendable, Value: Decodable & Sendable>(
        _ url: URL, _ body: Body
    ) async throws -> Value {
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
        request.httpMethod = "POST"
        request.httpShouldHandleCookies = false
        request.setValue("no-store", forHTTPHeaderField: "Cache-Control")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        request.httpBody = try JSONEncoder.backend.encode(body)

        try await checkSession()
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await load(request)
        } catch {
            try await checkSession()
            throw Failure.unavailable
        }
        try await checkSession()
        guard let http = response as? HTTPURLResponse, http.url == url else { throw Failure.invalidResponse }
        // Never display server response bodies or retry a phrase against a new session.
        switch http.statusCode {
        case 200:
            guard let value = try? JSONDecoder.backend.decode(Value.self, from: data) else {
                throw Failure.invalidResponse
            }
            return value
        case 401, 403: throw Failure.signInRequired
        case 404: throw url == contextURL ? Failure.messageChanged : Failure.serverUpdateRequired
        default: throw Failure.unavailable
        }
    }
}

private func validReference(_ value: String) -> Bool {
    !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && value.utf8.count <= 512 &&
        !value.unicodeScalars.contains { $0.properties.generalCategory == .control }
}

private extension SavedMessageResults {
    func validate(after cursor: SavedMessageCursor?) throws {
        var seen: Set<String> = []
        guard matches.count <= 20, matches.allSatisfy({ match in
            validReference(match.messageId) && validReference(match.contactId) &&
                !match.excerpt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                seen.insert(match.messageId).inserted
        }) else { throw SavedMessageReader.Failure.invalidResponse }
        guard let next = nextCursor else { return }
        // An empty opaque boundary is meaningful. Never turn it into a message ID.
        guard (next.messageId == nil) != (next.boundary == nil),
              next.messageId.map(validReference) ?? true else { throw SavedMessageReader.Failure.invalidResponse }
        if let cursor {
            guard next.timestamp <= cursor.timestamp,
                  next.timestamp != cursor.timestamp || next.messageId != cursor.messageId ||
                  next.boundary != cursor.boundary else { throw SavedMessageReader.Failure.invalidResponse }
        }
    }
}

private extension SavedMessageContext {
    func validate(for target: SavedMessageTarget) throws {
        guard contactId == target.contactId, messageId == target.messageId, messages.count <= 13 else {
            throw SavedMessageReader.Failure.invalidResponse
        }
        var seen: Set<String> = []
        var previous = Int64.min
        for line in messages {
            guard validReference(line.messageId), seen.insert(line.messageId).inserted,
                  line.timestamp >= previous else { throw SavedMessageReader.Failure.invalidResponse }
            previous = line.timestamp
        }
        guard let line = messages.first(where: { $0.messageId == messageId }),
              line.timestamp == target.timestamp, line.editedAtMs == target.editedAtMs,
              [line.originalText, line.translatedText].compactMap({ $0 }).contains(where: {
                  !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
              }) else { throw SavedMessageReader.Failure.messageChanged }
    }
}

// A 307 or 308 must not forward private POST bodies to another endpoint.
private final class SavedSearchRedirectPolicy: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

extension APIClient {
    func savedMessageReader(for server: ServerConfiguration, isCurrent: @escaping SavedMessageReader.IsCurrent) throws -> SavedMessageReader {
        guard configuration == server else { throw CancellationError() }
        return try SavedMessageReader(server: server, token: token, isCurrent: isCurrent) { [session] request in
            try await session.data(for: request, delegate: SavedSearchRedirectPolicy())
        }
    }
}

extension AppSession {
    func savedMessageReader() async throws -> SavedMessageReader {
        guard let server = configuration, phase == .ready, !demoMode, !requiresWhatsAppLink else {
            throw SavedMessageReader.Failure.unavailable
        }
        return try await api.savedMessageReader(for: server, isCurrent: savedMessageSession(for: server))
    }

    func savedMessageSession(for server: ServerConfiguration) -> SavedMessageReader.IsCurrent {
        let epoch = topicAccountEpoch
        let phone = backendStatus.phone
        return { [weak self] in
            guard let self else { return false }
            return self.configuration == server && self.topicAccountEpoch == epoch &&
                self.phase == .ready && self.backendStatus.phone == phone &&
                !self.demoMode && !self.requiresWhatsAppLink
        }
    }
}
