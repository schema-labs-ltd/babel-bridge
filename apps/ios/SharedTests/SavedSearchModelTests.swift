import SwiftUI
import XCTest
#if os(macOS)
@testable import BabelBridgeMac
#else
@testable import WhatsAppTranslator
#endif

private typealias Hit = SavedMessageResults.Match

private func hit(_ id: String = "target", contact: String = "family", edited: Int64? = nil) -> Hit {
    .init(contactId: contact, messageId: id, timestamp: 200, editedAtMs: edited, excerpt: "Red pine", source: .original)
}

@MainActor
private final class ScriptedSearch: SavedMessageSource {
    var pages: [Result<SavedMessageResults, SavedMessageReader.Failure>] = [
        .success(.init(matches: [hit()], nextCursor: nil))
    ]
    var searches: [String] = []
    var boundaries: [String?] = []
    var targets: [String] = []
    var contextFailure: SavedMessageReader.Failure?
    var beforeReply: (() -> Void)?

    func search(_ input: String, before cursor: SavedMessageCursor?) async throws -> SavedMessageResults {
        searches.append(input)
        boundaries.append(cursor?.boundary)
        guard !pages.isEmpty else { throw SavedMessageReader.Failure.invalidResponse }
        let result = pages.removeFirst()
        beforeReply?()
        return try result.get()
    }

    func context(for match: Hit, query: String) async throws -> SavedMessageContext {
        targets.append(match.messageId)
        beforeReply?()
        if let contextFailure { throw contextFailure }
        let rows: [SavedMessageContext.Line] = ["before", match.messageId, "after"].map { id in
            .init(messageId: id, timestamp: 200, editedAtMs: nil, isFromMe: false, kind: "text",
                  originalText: "Red pine", translatedText: nil, senderName: nil)
        }
        return .init(contactId: match.contactId, messageId: match.messageId, messages: rows,
                     earlierIncomplete: true, laterIncomplete: false)
    }
}

@MainActor
final class SavedSearchModelTests: XCTestCase {
    private func setupSearch() throws -> (AppSession, ScriptedSearch, SavedSearchModel) {
        let suite = "SavedSearchTests-" + UUID().uuidString
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        addTeardownBlock { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let session = AppSession(preferences: AppPreferencesStore(defaults: defaults), demoMode: false)
        session.configuration = try ServerConfiguration.make(address: "https://example.test", password: "")
        session.phase = .ready
        session.mainTab = .chats
        session.contacts = [
            Contact(id: "family", name: "Family", phone: nil, type: "group", lastMessageTime: 200,
                    unreadCount: 2, pinnedAt: nil, lastMessagePreview: "Sample")
        ]
        let reader = ScriptedSearch()
        let model = SavedSearchModel(session: session, source: { reader })
        model.edit("  pine  ")
        return (session, reader, model)
    }

    func testOnlyExplicitSearchAndPreviewReadDataAndLeaveChatAlone() async throws {
        let (session, reader, model) = try setupSearch()
        session.searchText = "filter"
        XCTAssertTrue(reader.searches.isEmpty)
        model.edit(String(repeating: "a", count: 121))
        XCTAssertNil(model.submit())
        XCTAssertEqual(model.failure, .invalidPhrase)
        XCTAssertTrue(reader.searches.isEmpty)
        model.edit("  pine  ")
        await model.submit()?.value
        XCTAssertEqual(reader.searches, ["pine"])
        XCTAssertTrue(reader.targets.isEmpty)
        XCTAssertNil(model.preview(hit(edited: 201)))
        XCTAssertNil(model.preview(hit(contact: "absent")))
        await model.preview(hit())?.value
        XCTAssertTrue(model.mayOpen(hit()))
        XCTAssertEqual(reader.targets, ["target"])
        XCTAssertEqual(model.window?.messages.map(\.messageId), ["before", "target", "after"])
        XCTAssertEqual(model.window?.earlierIncomplete, true)
        model.back()
        XCTAssertNil(model.selected)
        XCTAssertNil(model.window)
        XCTAssertEqual(model.matches.map(\.messageId), ["target"])
        XCTAssertEqual(model.query, "  pine  ")
        XCTAssertEqual(session.searchText, "filter")
        XCTAssertEqual(session.contacts.first?.unreadCount, 2)
        XCTAssertNil(session.selectedContactID)
        XCTAssertTrue(session.messages.isEmpty)
    }

    func testEndingTextEntryDoesNotCancelTheSubmittedSearchOrClearItsResults() async throws {
        let (_, reader, model) = try setupSearch()
        let request = model.submit()
        model.edit("  pine  ")
        XCTAssertTrue(model.loading)
        await request?.value
        model.edit("  pine  ")
        XCTAssertEqual(model.phrase, "pine")
        XCTAssertEqual(model.matches.map(\.messageId), ["target"])
        await model.preview(hit())?.value
        model.edit("  pine  ")
        XCTAssertTrue(model.mayOpen(hit()))
        XCTAssertEqual(reader.searches, ["pine"])
        model.edit("pine forest")
        XCTAssertTrue(model.matches.isEmpty)
        XCTAssertNil(model.window)
        XCTAssertNil(model.selected)
    }

    func testCancelAndResubmitCanResetTheSameQuery() async throws {
        let (_, reader, model) = try setupSearch()
        let request = model.submit()
        model.resetResults()
        await request?.value
        XCTAssertFalse(model.loading)
        XCTAssertTrue(model.matches.isEmpty)
        XCTAssertTrue(model.phrase.isEmpty)
        XCTAssertEqual(model.query, "  pine  ")
        reader.pages = [.success(.init(matches: [hit()], nextCursor: nil))]
        await model.submit()?.value
        XCTAssertEqual(model.matches.map(\.messageId), ["target"])
        reader.pages = [.success(.init(matches: [hit("new")], nextCursor: nil))]
        await model.submit()?.value
        XCTAssertEqual(model.matches.map(\.messageId), ["new"])
    }

    func testEmptyPageAndFailureKeepOpaqueBoundaryUntilRetrySucceeds() async throws {
        let (_, reader, model) = try setupSearch()
        let cursor = SavedMessageCursor(timestamp: 500, messageId: nil, boundary: "opaque")
        reader.pages.insert(.failure(.unavailable), at: 0)
        reader.pages.insert(.success(.init(matches: [], nextCursor: cursor)), at: 0)
        await model.submit()?.value
        XCTAssertEqual(model.cursor?.boundary, "opaque")
        let request = model.older()
        XCTAssertNil(model.older())
        await request?.value
        XCTAssertEqual(model.failure, .unavailable)
        await model.retry()?.value
        XCTAssertNil(model.failure)
        XCTAssertEqual(reader.boundaries, [nil, "opaque", "opaque"])
        XCTAssertEqual(model.matches.map(\.messageId), ["target"])
        XCTAssertNil(model.older())
    }

    func testDismissalAndEditsDiscardEvenNonCancellableReplies() async throws {
        let (_, reader, model) = try setupSearch()
        model.observeChanges()
        reader.beforeReply = { [weak model] in model?.edit("next") }
        await model.submit()?.value
        XCTAssertTrue(model.matches.isEmpty)
        XCTAssertEqual(model.query, "next")
        XCTAssertFalse(model.loading)
        reader.pages = [.success(.init(matches: [hit()], nextCursor: nil))]
        reader.beforeReply = { [weak model] in model?.close() }
        await model.submit()?.value
        XCTAssertTrue(model.matches.isEmpty)
        XCTAssertTrue(model.query.isEmpty)
        XCTAssertNil(model.failure)
    }

    func testSessionReplacementClearsTheSearchBeforeShowingContext() async throws {
        let (session, reader, model) = try setupSearch()
        model.observeChanges()
        await model.submit()?.value
        reader.beforeReply = { session.topicAccountEpoch = UUID() }
        await model.preview(hit())?.value
        XCTAssertFalse(model.active)
        XCTAssertNil(model.window)
        XCTAssertTrue(model.query.isEmpty)
        XCTAssertTrue(model.matches.isEmpty)
        XCTAssertTrue(session.savedSearchObservers.isEmpty)
    }

    func testHiddenMessagesAndMissingContactsNeverBecomeResultsOrContext() async throws {
        let (session, reader, model) = try setupSearch()
        session.preferences.hide(messageIDs: ["before", "hidden"])
        reader.pages = [.success(.init(matches: [hit(), hit("hidden"), hit("other", contact: "gone")], nextCursor: nil))]
        await model.submit()?.value
        XCTAssertEqual(model.matches.map(\.messageId), ["target"])
        await model.preview(hit())?.value
        XCTAssertEqual(model.window?.messages.map(\.messageId), ["target", "after"])
        session.preferences.hide(messageIDs: ["target"])
        XCTAssertFalse(model.mayOpen(hit()))
        model.visibilityChanged()
        XCTAssertTrue(model.changed)
        XCTAssertNil(model.window)
        XCTAssertTrue(model.matches.isEmpty)
    }

    func testOnlyMatchingChatNamesAreResolvedAndChangesTakeEffectImmediately() async throws {
        let (session, reader, model) = try setupSearch()
        session.contacts.insert(
            Contact(id: "elsewhere", name: "Other", phone: nil, type: "private", lastMessageTime: 300,
                    unreadCount: 0, pinnedAt: nil, lastMessagePreview: "Unrelated"), at: 0
        )
        XCTAssertTrue(model.contacts.isEmpty)
        reader.pages = [.success(.init(matches: [hit(), hit("second")], nextCursor: nil))]
        await model.submit()?.value
        XCTAssertEqual(model.contacts, ["family": "Family"])
        var preferences = session.preferences.conversationPreferences(for: "family")
        preferences.nickname = "Home"
        session.preferences.setConversationPreferences(preferences, for: "family")
        XCTAssertEqual(model.contacts, ["family": "Home"])
        await model.preview(hit())?.value
        session.contacts.removeAll { $0.id == "family" }
        XCTAssertTrue(model.contacts.isEmpty)
        XCTAssertFalse(model.mayOpen(hit()))
        model.visibilityChanged()
        XCTAssertTrue(model.changed)
        XCTAssertNil(model.window)
        XCTAssertTrue(model.matches.isEmpty)
    }

    func testChangedOrUnauthorizedContextClearsEarlierResults() async throws {
        for reason in [SavedMessageReader.Failure.messageChanged, .signInRequired] {
            let (_, reader, model) = try setupSearch()
            await model.submit()?.value
            reader.contextFailure = reason
            await model.preview(hit())?.value
            XCTAssertTrue(model.matches.isEmpty)
            XCTAssertNil(model.selected)
            XCTAssertNil(model.window)
            XCTAssertEqual(model.changed, reason == .messageChanged)
            if reason == .signInRequired {
                XCTAssertEqual(model.failure, .signInRequired)
                XCTAssertTrue(model.query.isEmpty)
            }
        }
    }

    func testEditsDuringARequestAndReconnectInvalidateOnlyActiveWindows() async throws {
        let (session, reader, first) = try setupSearch()
        let secondReader = ScriptedSearch()
        let second = SavedSearchModel(session: session, source: { secondReader })
        first.observeChanges()
        second.observeChanges()
        second.edit("another")
        await second.submit()?.value
        reader.beforeReply = {
            for notify in session.savedSearchObservers.values { notify("after") }
        }
        await first.submit()?.value
        XCTAssertFalse(first.changed)
        await first.preview(hit())?.value
        XCTAssertTrue(first.changed)
        XCTAssertNil(first.window)
        XCTAssertFalse(second.changed)
        XCTAssertEqual(second.matches.count, 1)
        first.close()
        XCTAssertEqual(session.savedSearchObservers.count, 1)
        for notify in session.savedSearchObservers.values { notify(nil) }
        XCTAssertTrue(second.changed)
        XCTAssertTrue(second.matches.isEmpty)
        XCTAssertFalse(first.changed)
        second.close()
        XCTAssertTrue(session.savedSearchObservers.isEmpty)
    }

    func testPreviewAnchorIncludesThePhraseWithoutLosingContext() {
        let paragraph = String(repeating: "Earlier line\n", count: 30)
        let longLine = String(repeating: "🌲森", count: 180)
        for (prefix, suffix) in [(paragraph, ""), ("", paragraph), (longLine, longLine), ("Short ", " line")] {
            let value = prefix + "Pine 🌲" + suffix
            let passage = SavedHighlight.passage(value, matching: "pine 🌲")
            XCTAssertEqual(passage.before + passage.focus + passage.after, value)
            XCTAssertTrue(passage.focus.contains("Pine 🌲"))
            XCTAssertLessThan(passage.focus.count, 100)
        }
        let multiline = SavedHighlight.passage("Earlier\nRed\npine\nLater", matching: "red\npine")
        XCTAssertEqual(multiline.focus, "Red\npine")
        XCTAssertEqual(SavedHighlight.passage("Other", matching: "pine").focus, "Other")
    }

    func testLiteralUnicodeHighlightDoesNotTurnMessageMarkupIntoLinks() throws {
        let value = "[PINE 🌲](https://example.test)"
        let rendered = SavedHighlight.text(value, matching: "pine 🌲")
        XCTAssertEqual(String(rendered.characters), value)
        let range = try XCTUnwrap(rendered.range(of: "PINE 🌲"))
        XCTAssertEqual(rendered[range].backgroundColor, .yellow)
        XCTAssertTrue(rendered.runs.allSatisfy { $0.link == nil })
    }

    func testDemoSearchAndContextUseOnlyTheLocalTranslation() async throws {
        let row = ChatMessage.demo(id: "one", contactID: "family", timestamp: 100, fromMe: false,
                                   body: "Pino", translated: "Pine 🌲", sender: "Sam")
        let source = DemoMessageSearch(messages: ["family": [row]])
        let page = try await source.search("pine", before: nil)
        let match = try XCTUnwrap(page.matches.first)
        XCTAssertEqual(match.source, .translation)
        let window = try await source.context(for: match, query: "pine")
        XCTAssertEqual(window.messages.first?.translatedText, "Pine 🌲")
    }
}
