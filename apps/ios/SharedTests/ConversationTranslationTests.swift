import XCTest
#if os(macOS)
@testable import BabelBridgeMac
#else
@testable import WhatsAppTranslator
#endif

@MainActor
final class ConversationTranslationTests: XCTestCase {
    func testMissingTranslationSettingDefaultsOffAndSavesExplicitly() throws {
        let legacy = try JSONDecoder().decode(ConversationSettings.self, from: Data(#"{"languageOverride":"Hungarian","translationStyle":"friendly","sendOriginalFollowUp":true}"#.utf8))
        XCTAssertFalse(legacy.translationEnabled)
        XCTAssertEqual(legacy.languageOverride, "Hungarian")
        XCTAssertTrue(legacy.sendOriginalFollowUp)
        let encoded = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(legacy)) as? [String: Any])
        XCTAssertEqual(encoded["translationEnabled"] as? Bool, false)
    }

    func testPeopleAndGroupsKeepIndependentSettingsInChatsAndUnifiedMessages() async throws {
        let session = AppSession(demoMode: true)
        await session.start()
        let personID = "person@s.whatsapp.net"
        let groupID = "family@g.us"
        let person = try await session.conversationSettings(for: personID)
        let group = try await session.conversationSettings(for: groupID)
        XCTAssertFalse(person.translationEnabled)
        XCTAssertFalse(group.translationEnabled)
        var enabled = ConversationSettings(languageOverride: "Hungarian", translationStyle: "friendly", translationEnabled: true)
        try await session.saveConversationSettings(enabled, for: groupID)
        session.mainTab = .messages
        let groupFromMessages = try await session.conversationSettings(for: groupID)
        XCTAssertEqual(groupFromMessages, enabled)
        let personFromMessages = try await session.conversationSettings(for: personID)
        XCTAssertFalse(personFromMessages.translationEnabled)
        enabled.translationEnabled = false
        try await session.saveConversationSettings(enabled, for: groupID)
        session.mainTab = .chats
        let restored = try await session.conversationSettings(for: groupID)
        XCTAssertFalse(restored.translationEnabled)
        XCTAssertEqual(restored.languageOverride, "Hungarian")
        XCTAssertEqual(restored.translationStyle, "friendly")
    }

    func testSettingsEventsRefreshOnlyTheNamedConversation() async throws {
        let session = AppSession(demoMode: true)
        await session.start()
        let event = try JSONDecoder().decode(LiveEvent.self, from: Data(#"{"type":"conversation_settings_updated","chat_id":"family@g.us","settings":{"translationEnabled":true,"languageOverride":"Hungarian","translationStyle":null,"sendOriginalFollowUp":false}}"#.utf8))
        session.handle(event)
        XCTAssertEqual(session.savedConversationSettings["family@g.us"]?.translationEnabled, true)
        XCTAssertNil(session.savedConversationSettings["person@s.whatsapp.net"])
        session.forgetServer()
        XCTAssertTrue(session.savedConversationSettings.isEmpty)
    }

    func testOriginalVoicePreparationDoesNotPresentAsAITranslation() throws {
        let raw = #"{"id":"note","contactId":"family@g.us","transcript":"","translation":"","targetLanguage":"","voice":"original","audioData":"Zml4dHVyZQ==","originalData":"Zml4dHVyZQ==","mimeType":"audio/mpeg","durationSeconds":1,"originalFollowUp":false,"isTranslated":false}"#
        let note = try JSONDecoder().decode(TranslatedVoiceNote.self, from: Data(raw.utf8))
        XCTAssertFalse(note.usesTranslation)
        XCTAssertFalse(note.originalFollowUp)
        var legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
        legacy.removeValue(forKey: "isTranslated")
        // Older cached preparations predate original-only voice sends.
        let translated = try JSONDecoder().decode(TranslatedVoiceNote.self, from: JSONSerialization.data(withJSONObject: legacy))
        XCTAssertTrue(translated.usesTranslation)
    }
}

@MainActor
final class MessageTextChoiceTests: XCTestCase {
    func testSentDraftOffersTranslationFirstAndIncomingDoesTheReverse() throws {
        let samples = try XCTUnwrap(ChatMessage.demoMessages["virag@s.whatsapp.net"])
        let sent = try XCTUnwrap(samples.first { $0.isFromMe && $0.isTranslated })
        let received = try XCTUnwrap(samples.first { !$0.isFromMe && $0.isTranslated })
        for message in [sent, received] {
            for showAlternate in [false, true] {
                let choice = MessageTextChoice(message, showAlternate: showAlternate)
                let showsOriginal = message.isFromMe != showAlternate
                XCTAssertEqual(choice.text, showsOriginal ? message.originalText : message.translatedText)
                XCTAssertEqual(choice.copyText, choice.text)
                XCTAssertEqual(choice.action?.title, showsOriginal ? "Show translation" : "Show original")
                XCTAssertEqual(choice.action?.label(caption: choice.isCaption),
                               showsOriginal ? "Show translated message" : "Show original message")
            }
        }
    }

    func testAlbumActionsAndCopyFollowTheFirstVisibleCaption() throws {
        let blank = try media("first", caption: " \n")
        let caption = try media("second", caption: "Hello")
        let other = try media("third", caption: "Other", translated: "Más")
        let album = [blank, caption, other]
        let draft = MessageTextChoice(blank, album: album, showAlternate: false)
        XCTAssertEqual(draft.copyText, "Hello")
        XCTAssertEqual(draft.action?.label(caption: draft.isCaption), "Show translated caption")
        let translation = MessageTextChoice(blank, album: album, showAlternate: true)
        XCTAssertEqual(translation.text, "Szia")
        XCTAssertEqual(translation.copyText, translation.text)
        XCTAssertEqual(translation.action?.title, "Show original")
        let single = MessageTextChoice(caption, showAlternate: true)
        XCTAssertEqual(single.text, translation.text)
        XCTAssertEqual(single.action?.label(caption: single.isCaption), "Show original caption")
        let incoming = try media("received", caption: "Hello", fromMe: false)
        XCTAssertEqual(MessageTextChoice(incoming, showAlternate: false).action, .original)
        XCTAssertEqual(MessageTextChoice(incoming, showAlternate: true).copyText, "Hello")
    }

    func testNoTextToggleForEmptyIdenticalOrUnavailableVersions() throws {
        let blank = try media("first", caption: " ")
        let same = try media("same", caption: "Hello", translated: "Hello")
        let audio = try media("audio", caption: "", kind: "audio")
        let missing = try media("missing", caption: "Hello", translated: "\n")
        let revoked = try media("deleted", caption: "Hello", kind: "revoked")
        for message in [blank, same, audio, missing, revoked] {
            let choice = MessageTextChoice(message, showAlternate: true)
            XCTAssertNil(choice.action)
            XCTAssertEqual(choice.text, message.displayText)
        }
        XCTAssertNil(MessageTextChoice(revoked, showAlternate: false).copyText)
        XCTAssertNil(MessageTextChoice(blank, album: [blank, blank], showAlternate: false).copyText)
        XCTAssertNil(MessageTextChoice(same, album: [same, try media("later", caption: "Hello")],
                                      showAlternate: false).action)
    }

    func testOutgoingEchoThatAlreadyDisplaysTheTranslationOffersOriginal() throws {
        let echo = try media("echo", caption: "Szia", original: "Hello")
        let choice = MessageTextChoice(echo, showAlternate: false)
        XCTAssertEqual(choice.text, "Szia")
        XCTAssertEqual(choice.action, .original)
        XCTAssertEqual(MessageTextChoice(echo, showAlternate: true).text, "Hello")
    }

    private func media(_ id: String, caption: String, kind: String = "image",
                       fromMe: Bool = true, original: String? = nil,
                       translated: String = "Szia") throws -> ChatMessage {
        let object: [String: Any] = [
            "id": id, "contactId": "example", "timestamp": 123, "isFromMe": fromMe,
            "isForwarded": false, "chatType": "private", "contentType": kind,
            "content": ["type": kind, "caption": caption],
            "originalText": original ?? caption, "translatedText": translated, "isTranslated": true
        ]
        return try JSONDecoder().decode(ChatMessage.self, from: JSONSerialization.data(withJSONObject: object))
    }
}

@MainActor
final class PendingAIReplyTests: XCTestCase {
    private func incoming() throws -> ChatMessage {
        let json = #"{"id":"source","contactId":"family@g.us","timestamp":100,"isFromMe":false,"isForwarded":false,"chatType":"group","contentType":"Image","content":{"caption":"Dinner?"},"isTranslated":false}"#
        return try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
    }

    func testEditingOrReselectingDuringGenerationProtectsTheNewDraft() async throws {
        let session = AppSession(demoMode: true)
        session.phase = .ready
        let message = try incoming()
        var draft = UnifiedReplyDraft()
        draft.select(message)
        draft.updateText("Earlier", latestMessage: nil)
        var attempts = 0
        for action in ["edit", "undo", "reselect", "attachment", "send"] {
            draft.select(message)
            let original = draft.text
            let task = draft.pendingAIReply.start(to: message, in: session, source: { draft.selected }, generate: { _ in
                attempts += 1
                switch action {
                case "edit":
                    draft.updateText("Newer", latestMessage: nil)
                case "undo":
                    draft.updateText("Temporary", latestMessage: nil)
                    draft.updateText(original, latestMessage: nil)
                case "reselect":
                    draft.cancelSelection()
                    draft.select(message)
                case "attachment":
                    draft.beginAttachment(latestMessage: message)
                default:
                    draft.finishSending(to: message)
                    draft.select(message)
                }
                return "Obsolete"
            }, apply: { draft.updateText($0, latestMessage: nil) })
            await task.value
            XCTAssertTrue(task.isCancelled, action)
            XCTAssertEqual(draft.text, action == "send" ? "" : "Newer", action)
        }
        XCTAssertEqual(attempts, 5)
    }

    func testOnlyTheLatestRequestAppliesEvenWhenThePreviousOneIgnoresCancellation() async throws {
        let session = AppSession(demoMode: true)
        session.phase = .ready
        let message = try incoming()
        var pending = PendingAIReply()
        var results = [String]()
        let first = pending.start(to: message, in: session, source: { message }, generate: { _ in
            XCTAssertTrue(session.activeMessageActionIDs.contains(message.id))
            let next = pending.start(to: message, in: session, source: { message }, generate: session.generateAIReply) {
                results.append($0)
            }
            await next.value
            return "Late result"
        }, apply: { results.append($0) })
        await first.value
        XCTAssertTrue(first.isCancelled)
        XCTAssertEqual(results.count, 1)
        XCTAssertNotEqual(results.first, "Late result")
        XCTAssertTrue(session.activeMessageActionIDs.isEmpty)
        XCTAssertTrue(session.aiReplyOwners.isEmpty)
        XCTAssertNil(session.errorMessage)
    }

    func testReplacedRequestCannotClearANewerBusyIndicatorOrATranslation() async throws {
        let session = AppSession(demoMode: true)
        session.phase = .ready
        let message = try incoming()
        var pending = PendingAIReply()
        let newer = UUID()
        let task = pending.start(to: message, in: session, source: { message }, generate: { _ in
            session.aiReplyOwners[message.id] = newer
            throw APIError.server("Old failure")
        }, apply: { _ in XCTFail("A replaced request applied") })
        await task.value
        XCTAssertNil(session.errorMessage)
        XCTAssertEqual(session.aiReplyOwners[message.id], newer)
        XCTAssertTrue(session.activeMessageActionIDs.contains(message.id))

        // A non-AI action holds the message busy.
        session.aiReplyOwners[message.id] = nil
        let blocked = pending.start(to: message, in: session, source: { message }, generate: { _ in
            XCTFail("Started during another action")
            return nil
        }, apply: { _ in XCTFail("Applied during another action") })
        await blocked.value
        XCTAssertTrue(session.activeMessageActionIDs.contains(message.id))
    }

    func testChatNavigationSessionAndSourceChangesSuppressBothResultsAndErrors() async throws {
        let message = try incoming()
        for change in ["chat", "tab", "source", "account", "dismiss", "current"] {
            for fails in [false, true] {
                let session = AppSession(demoMode: true)
                session.phase = .ready
                session.mainTab = .chats
                session.selectedContactID = message.contactId
                var source: ChatMessage? = message
                var pending = PendingAIReply()
                var applied: String?
                var requested = false
                let task = pending.start(to: message, in: session, source: { source }, generate: { _ in
                    requested = true
                    switch change {
                    case "chat": session.selectedContactID = "another"
                    case "tab": session.mainTab = .messages
                    case "source": source = nil
                    case "account": session.topicAccountEpoch = UUID()
                    case "dismiss": pending.cancel()
                    default: break
                    }
                    if fails { throw APIError.server("Unavailable") }
                    return "Editable reply"
                }, apply: { applied = $0 })
                await task.value
                XCTAssertTrue(requested)
                XCTAssertEqual(applied, change == "current" && !fails ? "Editable reply" : nil, change)
                XCTAssertEqual(session.errorMessage != nil, change == "current" && fails, change)
            }
        }
    }
}

@MainActor
final class ReplyOnlyTests: XCTestCase {
    func testSettingDefaultsOffAndEncodesExplicitChoice() throws {
        let old = try JSONDecoder().decode(ConversationSettings.self, from: Data("{}".utf8))
        XCTAssertFalse(old.replyOnly)
        let enabled = ConversationSettings(replyOnly: true)
        XCTAssertEqual(try JSONDecoder().decode(ConversationSettings.self, from: JSONEncoder().encode(enabled)), enabled)
    }

    func testOnlyIncomingRepliesInTheSelectedConversationCanSend() async throws {
        let session = AppSession(demoMode: true)
        await session.start()
        let incoming = try XCTUnwrap(session.messages.values.joined().first { !$0.isFromMe && !$0.isReaction })
        let id = incoming.contactId
        try await session.saveConversationSettings(ConversationSettings(replyOnly: true), for: id)
        XCTAssertFalse(session.canSend(to: id, reply: nil))
        XCTAssertTrue(session.canSend(to: id, reply: incoming.replyTarget))
        XCTAssertTrue(session.feedReplyNeedsQuote(incoming))
        let blocked = await session.send(text: "Unprompted", to: id)
        XCTAssertFalse(blocked)
        XCTAssertFalse(session.startPhotoSend([OutgoingImage(data: Data([1]), mimeType: "image/jpeg")], to: id))
        let sent = await session.send(text: "A considered reply", to: id, reply: incoming.replyTarget, replyOnlyIfNotLatest: true)
        XCTAssertTrue(sent)
        let outgoing = try XCTUnwrap(session.messages[id]?.last)
        XCTAssertFalse(session.canSend(to: id, reply: outgoing.replyTarget))
        XCTAssertTrue(session.canSend(to: "unrestricted@g.us", reply: nil))
        try await session.saveConversationSettings(ConversationSettings(replyOnly: false), for: id)
        XCTAssertTrue(session.canSend(to: id, reply: nil))
    }

    func testAutomaticFeedDestinationIsNotAnExplicitReplyAndCancelClearsIntent() async throws {
        let session = AppSession(demoMode: true)
        await session.start()
        let incoming = try XCTUnwrap(session.messages.values.joined().first { !$0.isFromMe })
        var draft = UnifiedReplyDraft()
        draft.updateText("Draft", latestMessage: incoming)
        XCTAssertFalse(draft.isExplicitReply)
        draft.cancelSelection()
        XCTAssertNotNil(draft.beginAttachment(latestMessage: incoming))
        XCTAssertFalse(draft.isExplicitReply)
        draft.select(incoming)
        XCTAssertTrue(draft.isExplicitReply)
        draft.finishMediaSending(to: incoming)
        XCTAssertFalse(draft.isExplicitReply)
        XCTAssertEqual(draft.drafts[incoming.contactId], "Draft")
    }

    func testLiveReplyOnlySettingRefreshesWithoutRelaunch() async throws {
        let session = AppSession(demoMode: true)
        await session.start()
        let event = try JSONDecoder().decode(LiveEvent.self, from: Data(#"{"type":"conversation_settings_updated","chat_id":"family@g.us","settings":{"replyOnly":true}}"#.utf8))
        session.handle(event)
        XCTAssertTrue(session.isReplyOnly("family@g.us"))
        XCTAssertFalse(session.canSend(to: "family@g.us", reply: nil))
        XCTAssertFalse(session.isReplyOnly("other@g.us"))
    }
}
