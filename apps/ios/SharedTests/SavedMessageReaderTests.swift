import XCTest
#if os(macOS)
@testable import BabelBridgeMac
#else
@testable import WhatsAppTranslator
#endif

private let searchMatch = #"{"contactId":"family","messageId":"m2","timestamp":200,"editedAtMs":201,"source":"translatedCaption","excerpt":"Red [Pine] 🌲"}"#
private let searchLine = #"{"messageId":"m2","timestamp":200,"editedAtMs":201,"isFromMe":false,"kind":"image","translatedText":"Red [Pine] 🌲"}"#

private func savedResponse(_ request: URLRequest, _ json: String, status: Int = 200) throws -> (Data, URLResponse) {
    let url = try XCTUnwrap(request.url)
    let response = try XCTUnwrap(HTTPURLResponse(url: url, statusCode: status, httpVersion: nil, headerFields: nil))
    return (Data(json.utf8), response)
}

private func savedReader(_ json: String, status: Int = 200) throws -> SavedMessageReader {
    let server = try ServerConfiguration.make(address: "https://saved.example.test/chat", password: "")
    return try SavedMessageReader(server: server, token: nil, isCurrent: { true }) { request in
        try savedResponse(request, json, status: status)
    }
}

private func savedWindow(_ lines: String) -> String {
    #"{"contactId":"family","messageId":"m2","messages":[\#(lines)],"earlierIncomplete":true,"laterIncomplete":false}"#
}

@MainActor
final class SavedMessageReaderTests: XCTestCase {
    func testExplicitLookupsUsePostAndKeepQueriesOutOfURLs() async throws {
        let server = try ServerConfiguration.make(address: "https://saved.example.test/chat/", password: "")
        let reader = try SavedMessageReader(server: server, token: "fixture", isCurrent: { true }) { request in
            XCTAssertEqual(request.httpMethod, "POST")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cache-Control"), "no-store")
            XCTAssertEqual(request.cachePolicy, .reloadIgnoringLocalCacheData)
            XCTAssertFalse(request.httpShouldHandleCookies)
            let bytes = try XCTUnwrap(request.httpBody)
            let body = try XCTUnwrap(JSONSerialization.jsonObject(with: bytes) as? [String: Any])
            XCTAssertEqual(body["query"] as? String, "[pine] 🌲")
            if request.url?.absoluteString == "https://saved.example.test/chat/api/message-search" {
                XCTAssertNil(body["cursor"])
                return try savedResponse(request, #"{"matches":[\#(searchMatch)],"nextCursor":null}"#)
            }
            XCTAssertEqual(request.url?.absoluteString, "https://saved.example.test/chat/api/message-context")
            XCTAssertEqual(body["contactId"] as? String, "family")
            XCTAssertEqual(body["messageId"] as? String, "m2")
            XCTAssertEqual(body["timestamp"] as? Int, 200)
            XCTAssertEqual(body["editedAtMs"] as? Int, 201)
            return try savedResponse(request, savedWindow(searchLine))
        }
        let results = try await reader.search("  [pine] 🌲\n")
        let hit = try XCTUnwrap(results.matches.first)
        XCTAssertEqual(hit.source, .translatedCaption)
        let context = try await reader.context(for: hit, query: "[pine] 🌲")
        XCTAssertEqual(context.messages.first?.translatedText, "Red [Pine] 🌲")
        XCTAssertTrue(context.earlierIncomplete)
    }

    func testValidationCountsScalarsBeforeAnyNetworkWork() throws {
        let valid = String(repeating: "👍🏽", count: 60)
        XCTAssertEqual(try SavedMessageReader.phrase(valid), valid)
        for phrase in [" \n\t ", valid + "a"] {
            XCTAssertThrowsError(try SavedMessageReader.phrase(phrase)) { error in
                XCTAssertEqual(error as? SavedMessageReader.Failure, .invalidPhrase)
            }
        }
    }

    func testEmptyPagePassesThroughOpaqueBoundaryIncludingEmptyString() async throws {
        let empty = try savedReader(#"{"matches":[],"nextCursor":{"timestamp":300,"boundary":""}}"#)
        let first = try await empty.search("pine")
        let cursor = try XCTUnwrap(first.nextCursor)
        let server = try ServerConfiguration.make(address: "https://saved.example.test", password: "")
        let reader = try SavedMessageReader(server: server, token: nil, isCurrent: { true }) { request in
            XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
            let data = try XCTUnwrap(request.httpBody)
            let search = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            let sent = try XCTUnwrap(search["cursor"] as? [String: Any])
            XCTAssertEqual(sent["timestamp"] as? Int, 300)
            XCTAssertEqual(sent["boundary"] as? String, "")
            XCTAssertNil(sent["messageId"])
            return try savedResponse(request, #"{"matches":[\#(searchMatch)],"nextCursor":null}"#)
        }
        let second = try await reader.search("pine", before: cursor)
        XCTAssertEqual(second.matches.map(\.messageId), ["m2"])
    }

    func testTiedTimestampsAndBadPages() async throws {
        let cursor = SavedMessageCursor(timestamp: 200, messageId: "m3", boundary: nil)
        let page = try savedReader(#"{"matches":[\#(searchMatch)],"nextCursor":{"timestamp":200,"messageId":"m2"}}"#)
        let result = try await page.search("pine", before: cursor)
        XCTAssertEqual(result.nextCursor?.messageId, "m2")
        for json in [
            #"{"matches":[],"nextCursor":{"timestamp":200,"messageId":"m3"}}"#,
            #"{"matches":[],"nextCursor":{"timestamp":300,"messageId":"m4"}}"#,
            #"{"matches":[],"nextCursor":{"timestamp":199,"messageId":"m1","boundary":""}}"#,
            #"{"matches":[\#(searchMatch),\#(searchMatch)],"nextCursor":null}"#,
            #"{"matches":[],"nextCursor":{"timestamp":100}}"#,
        ] {
            do {
                _ = try await savedReader(json).search("pine", before: cursor)
                XCTFail("Accepted an invalid result page")
            } catch {
                XCTAssertEqual(error as? SavedMessageReader.Failure, .invalidResponse)
            }
        }
    }

    func testContextCannotSubstituteANeighbourOrNewRevision() async throws {
        let hit = try JSONDecoder().decode(SavedMessageResults.Match.self, from: Data(searchMatch.utf8))
        let correct = savedWindow(searchLine)
        let cases: [(String, SavedMessageReader.Failure)] = [
            (correct.replacingOccurrences(of: "family", with: "other"), .invalidResponse),
            (savedWindow(searchLine + "," + searchLine), .invalidResponse),
            (savedWindow(""), .messageChanged),
            (correct.replacingOccurrences(of: "201", with: "203"), .messageChanged),
            (correct.replacingOccurrences(of: "200", with: "199"), .messageChanged),
        ]
        for (json, expected) in cases {
            do {
                _ = try await savedReader(json).context(for: hit, query: "pine")
                XCTFail("Accepted a mismatched context")
            } catch { XCTAssertEqual(error as? SavedMessageReader.Failure, expected) }
        }
        do {
            _ = try await savedReader("", status: 404).context(for: hit, query: "pine")
            XCTFail("Expected an unavailable message")
        } catch { XCTAssertEqual(error as? SavedMessageReader.Failure, .messageChanged) }
    }

    func testFailedRequestsYieldOnlyFixedErrors() async throws {
        let cases: [(Int, SavedMessageReader.Failure)] = [
            (200, .invalidResponse), (401, .signInRequired),
            (404, .serverUpdateRequired), (503, .unavailable), (307, .unavailable),
        ]
        for (status, expected) in cases {
            do {
                _ = try await savedReader("private server response", status: status).search("pine")
                XCTFail("Expected a failure")
            } catch { XCTAssertEqual(error as? SavedMessageReader.Failure, expected) }
        }
    }

    func testReaderCannotBeMadeForAnEarlierServer() async throws {
        let first = try ServerConfiguration.make(address: "https://first.example.test", password: "")
        let second = try ServerConfiguration.make(address: "https://second.example.test", password: "")
        let api = APIClient()
        await api.configure(second)
        do {
            _ = try await api.savedMessageReader(for: first, isCurrent: { true })
            XCTFail("An old search must not use the currently configured server")
        } catch { XCTAssertTrue(error is CancellationError) }
    }

    func testNewAccountDropsInFlightResponseAndBlocksFurtherRequests() async throws {
        @MainActor final class State { var sent = 0 }
        let state = State()
        let server = try ServerConfiguration.make(address: "https://saved.example.test", password: "")
        let other = try ServerConfiguration.make(address: "https://other.example.test", password: "")
        let app = AppSession(demoMode: false)
        app.configuration = server
        app.phase = .ready
        let current = app.savedMessageSession(for: server)
        let reader = try SavedMessageReader(server: server, token: nil, isCurrent: current) { request in
            await MainActor.run {
                state.sent += 1
                // Keep the same phone, phase and epoch while changing servers.
                app.configuration = other
            }
            return try savedResponse(request, #"{"matches":[\#(searchMatch)],"nextCursor":null}"#)
        }
        for _ in 0..<2 {
            do {
                _ = try await reader.search("pine")
                XCTFail("Accepted a response after an account change")
            } catch { XCTAssertTrue(error is CancellationError) }
        }
        XCTAssertEqual(state.sent, 1)
        app.configuration = server
        app.topicAccountEpoch = UUID()
        XCTAssertFalse(current(), "A new sign-in to the same server must also invalidate old readers")
    }
}
