import Foundation
import XCTest

// The runner supplies throwaway connection settings. Use the real setup
// screen so the shipping app never needs a test flag or a password argument.
@MainActor
final class LiveBridgeUITests: XCTestCase {
    private enum Missing: Error {
        case setup, chats, toolbar, keyboardDismissal, receipt, source, menu, translation, foreground
    }

    private let source = "¿Quedamos el sábado para cenar?"
    private let app = XCUIApplication()

    func testLiveConversation() async throws {
        continueAfterFailure = false
        let settings = ProcessInfo.processInfo.environment
        let url = try localURL(settings["LIVE_URL"])
        let restart = try localURL(settings["LIVE_RESTART"])
        let password = try XCTUnwrap(settings["LIVE_PASSWORD"])
        guard !password.isEmpty else { return XCTFail("Missing native verification password") }
        app.launchArguments = ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        app.launch()
        log("setup")
        let address = app.textFields.firstMatch
        guard address.waitForExistence(timeout: 30) else { throw Missing.setup }
        try address.choose()
        // Return moves the real form to the password, scrolling it above
        // the iPhone keyboard if necessary.
        address.typeText(url.absoluteString + "\n")
        let secure = app.secureTextFields.firstMatch
        try secure.choose()
        guard address.value as? String == url.absoluteString else {
            log("address-mismatch")
            throw Missing.setup
        }
        secure.typeText(password + "\n")
        log("authentication")
        try openChats()
        log("chats")
        // The Messages feed also contains the contact names.
        guard app.buttons["Groups"].firstMatch.waitForExistence(timeout: 15) else { throw Missing.chats }
        #if os(iOS)
        log("groups")
        #endif
        for contact in ["Family", "Sam", "Lucía"] {
            try named(contact).requireVisible(timeout: 15)
        }
        #if os(iOS)
        log("contacts")
        #endif
        try named("Lucía").choose()
        let timeline = try conversationTimeline()
        guard named(source, in: timeline).waitForExistence(timeout: 20) else { throw Missing.source }
        log("source")
        log("first-send")
        try send("Before restart", in: timeline)
        log("translation")
        // Loading a chat with translation already enabled queues the text
        // automatically and can remove Translate from the message menu.
        #if os(iOS)
        try dismissKeyboard(in: timeline)
        log("keyboard-clear")
        #endif
        try enableTranslation()
        let transcript = try conversationTimeline()
        try translate(in: transcript)

        // A separate loopback listener checks the stored send and translation
        // before stopping the server. No app process or UI state is reset.
        log("restart")
        var request = URLRequest(url: restart, timeoutInterval: 100)
        request.httpMethod = "POST"
        request.setValue("Bearer \(password)", forHTTPHeaderField: "Authorization")
        let (_, response) = try await URLSession.shared.data(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 204 else {
            return XCTFail("Server restart was not confirmed")
        }
        log("recovery")
        guard app.state == .runningForeground else { throw Missing.foreground }
        // Another session sent this to the new process. It must arrive
        // without user input or another launch, even if the cache is warm.
        try named("Server online", in: transcript).requireVisible(timeout: 40)
        log("online")
        try named("Before restart", in: transcript).requireVisible(timeout: 15)
        try send("After restart", in: transcript)
        guard app.state == .runningForeground else { throw Missing.foreground }
        log("complete")
    }

    private func localURL(_ value: String?) throws -> URL {
        let url = try XCTUnwrap(URL(string: try XCTUnwrap(value)))
        let local = url.scheme == "http" && url.host == "127.0.0.1" &&
            url.user == nil && url.password == nil && (1...65535).contains(url.port ?? 0)
        return try XCTUnwrap(local ? url : nil, "Expected a loopback verification endpoint")
    }

    private func log(_ phase: String) {
        // No device identifiers, UI snapshots, credentials or message bodies
        // are exported from the private test log.
        print("BABEL-LIVE \(phase)")
    }

    private func namePredicate(_ name: String) -> NSPredicate {
        // macOS often exposes a text field's value or a button's title
        // where iOS exposes a label.
        #if os(macOS)
        return NSPredicate(format: "identifier == %@ OR label == %@ OR value == %@ OR title == %@",
                           name, name, name, name)
        #else
        return NSPredicate(format: "identifier == %@ OR label == %@", name, name)
        #endif
    }

    private func named(_ name: String, in container: XCUIElement? = nil) -> XCUIElement {
        elements(name, in: container ?? app).firstMatch
    }

    private func elements(_ name: String, in container: XCUIElement) -> XCUIElementQuery {
        // SwiftUI exposes some text and menu items as Other or PopUpButton.
        // A symbol with the same label is not an action.
        let image = NSNumber(value: XCUIElement.ElementType.image.rawValue)
        return container.descendants(matching: .any)
            .matching(NSPredicate(format: "elementType != %@", image))
            .matching(namePredicate(name))
    }

    private func conversationTimeline() throws -> XCUIElement {
        // On Mac the sidebar can also show the newest text as a chat
        // preview. Only the transcript scrolls above the message editor.
        let editor = app.textViews["message-composer-input"].firstMatch
        try editor.requireVisible(timeout: 20)
        let input = editor.frame
        let views = app.scrollViews.allElementsBoundByIndex.filter {
            let frame = $0.frame
            return frame.minX <= input.midX && frame.maxX >= input.midX &&
                frame.midY < input.minY && frame.height > input.height
        }
        return try XCTUnwrap(views.max(by: { $0.frame.height < $1.frame.height }))
    }

    private func openChats() throws {
        let choices = ["Don’t Allow", "Don't Allow"] as NSArray
        #if os(iOS)
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let chats = app.buttons["Chats"].firstMatch
        let deny = NSPredicate(format: "label IN %@", choices)
        var declines = 0
        var readySince: Date?
        var deadline = Date().addingTimeInterval(90)
        // Siri and notifications can appear after the feed. Give each
        // prompt its own window and stop scanning once both are declined.
        while declines < 2 {
            guard app.state != .notRunning else {
                log("app-exited")
                throw Missing.chats
            }
            guard Date() < deadline else {
                if app.state != .runningForeground { log("app-inactive") }
                if system.alerts.firstMatch.exists { log("system-alert") }
                if app.alerts.firstMatch.exists { log("app-alert") }
                if app.secureTextFields.firstMatch.exists { log("setup-still-open") }
                if app.staticTexts["Connecting securely…"].firstMatch.exists { log("connecting") }
                log(chats.exists ? "chats-blocked" : "chats-missing")
                throw Missing.chats
            }
            let alert = system.alerts.firstMatch.exists ? system.alerts.firstMatch : app.alerts.firstMatch
            if alert.exists {
                if alert.staticTexts["Couldn’t connect"].firstMatch.exists {
                    log("connection-alert")
                    throw Missing.chats
                }
                try alert.buttons.matching(deny).firstMatch.choose()
                declines += 1
                log("permission-declined")
                deadline = Date().addingTimeInterval(90)
                readySince = nil
            } else if app.state == .runningForeground, chats.exists {
                if let readySince {
                    if Date().timeIntervalSince(readySince) >= 8 { break }
                } else {
                    readySince = Date()
                }
            } else {
                readySince = nil
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        log("navigation")
        try toolbarCenter(chats).tap()
        #else
        let system = XCUIApplication(bundleIdentifier: "com.apple.UserNotificationCenter")
        let deny = NSPredicate(format: "label IN %@ OR title IN %@", choices, choices)
        let systemDecline = system.buttons.matching(deny)
        let chats = app.buttons.matching(namePredicate("Chats"))
        func visible(_ query: XCUIElementQuery) -> XCUIElement? {
            query.allElementsBoundByIndex.first { $0.isHittable && $0.isEnabled }
        }
        // AppSession publishes the feed before requesting Siri and notification
        // permissions and connecting live events. Allow late prompts even if
        // the toolbar is already visible. Some hosts ask for neither.
        let deadline = Date().addingTimeInterval(60)
        var readySince: Date?
        while Date() < deadline {
            guard app.state != .notRunning else {
                log("app-exited")
                throw Missing.chats
            }
            let decline = system.state == .notRunning ? nil : visible(systemDecline)
            if let decline {
                try decline.choose()
                log("permission-declined")
                readySince = nil
                if app.state == .runningBackground { app.activate() }
            } else if app.state == .runningForeground, let chats = visible(chats) {
                if let readySince {
                    if Date().timeIntervalSince(readySince) >= 8 {
                        try chats.choose()
                        return
                    }
                } else {
                    readySince = Date()
                }
            } else {
                readySince = nil
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        throw Missing.chats
        #endif
    }

    #if os(iOS)
    // iOS 26.5 can report visible toolbar controls as unhittable. Use a
    // settled, enabled button's measured centre, with no alert over it.
    private func toolbarCenter(_ button: XCUIElement) throws -> XCUICoordinate {
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deadline = Date().addingTimeInterval(45)
        var previous: CGRect?
        repeat {
            guard app.state != .notRunning else {
                log("app-exited")
                throw Missing.foreground
            }
            if app.state == .runningForeground, button.exists, button.isEnabled {
                let frame = button.frame
                let center = CGPoint(x: frame.midX, y: frame.midY)
                if frame == previous, !frame.isEmpty, app.frame.contains(center),
                   !app.alerts.firstMatch.exists, !system.alerts.firstMatch.exists,
                   app.state == .runningForeground {
                    let origin = app.frame.origin
                    return app.coordinate(withNormalizedOffset: .zero)
                        .withOffset(CGVector(dx: center.x - origin.x, dy: center.y - origin.y))
                }
                previous = frame
            } else {
                previous = nil
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        } while Date() < deadline
        log("toolbar-blocked")
        throw Missing.toolbar
    }

    private func dismissKeyboard(in timeline: XCUIElement) throws {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return }
        // Use the timeline's downward dismissal gesture, including on short
        // conversations where the scroll view itself cannot scroll.
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 100)))
        guard keyboard.wait(for: \.exists, toEqual: false, timeout: 10) else { throw Missing.keyboardDismissal }
    }
    #endif

    private func enableTranslation() throws {
        #if os(iOS)
        func toggle(_ value: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@",
                                             "toggle-translation", value)).firstMatch
        }
        let point = try toolbarCenter(toggle("Off"))
        log("toggle-off")
        point.tap()
        _ = try toolbarCenter(toggle("On"))
        #else
        try app.buttons.matching(namePredicate("Turn translation on")).firstMatch.choose()
        let enabled = app.buttons.matching(namePredicate("Turn translation off")).firstMatch
        try enabled.requireVisible(timeout: 15)
        #endif
        log("toggle-on")
    }

    private func send(_ text: String, in timeline: XCUIElement) throws {
        let editor = app.textViews["message-composer-input"].firstMatch
        try editor.choose()
        editor.typeText(text)
        try app.buttons.matching(namePredicate("Send message")).firstMatch.choose()
        let bubble = named(text, in: timeline)
        try bubble.requireVisible(timeout: 25)
        log("receipt")
        // Match the indicator in this bubble's footer. The first receipt
        // remains on screen when the second message is sent.
        // The grouped checkmarks can be exposed as an image or a group.
        let receipts = timeline.descendants(matching: .any).matching(namePredicate("Read"))
        let deadline = Date().addingTimeInterval(30)
        repeat {
            let frame = bubble.frame
            if receipts.allElementsBoundByIndex.contains(where: {
                let receipt = $0.frame
                let inline = abs(receipt.maxY - frame.maxY) < 5 && receipt.minX >= frame.maxX
                let below = abs(receipt.minY - frame.maxY - 2) < 5 && abs(receipt.maxX - frame.maxX) < 5
                return (inline || below) && $0.isHittable
            }) { return }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        } while Date() < deadline
        throw Missing.receipt
    }

    private func translate(in timeline: XCUIElement) throws {
        let message = named(source, in: timeline)
        try message.requireVisible(timeout: 15)
        let translated = named("[Spanish → English] \(source)", in: timeline)
        guard !translated.exists else { throw Missing.source }
        let point = try timestampPoint(beside: message, in: timeline)
        log("menu-request")
        #if os(macOS)
        point.rightClick()
        let action = try translationMenuItem()
        #else
        point.press(forDuration: 1.5)
        try named("Reply").requireVisible(timeout: 20)
        log("menu-open")
        let action = named("Translate")
        #endif
        try action.choose()
        log("menu-action")
        guard translated.wait(for: \.isHittable, toEqual: true, timeout: 20) else {
            log("translation-missing")
            throw Missing.translation
        }
        log("translated")
    }

    #if os(macOS)
    private func translationMenuItem() throws -> XCUIElement {
        // Ignore hidden main-menu commands. SwiftUI can expose the visible
        // command as a menu item, button or text within the context menu.
        func command(_ name: String, in menu: XCUIElement) -> XCUIElement? {
            elements(name, in: menu).allElementsBoundByIndex.first {
                $0.isEnabled && $0.isHittable && !$0.frame.isEmpty
            }
        }

        let deadline = Date().addingTimeInterval(20)
        var sawMenu = false
        var sawReply = false
        repeat {
            for menu in app.menus.allElementsBoundByIndex {
                sawMenu = true
                guard command("Reply", in: menu) != nil else { continue }
                if !sawReply { log("menu-open") }
                sawReply = true
                if let action = command("Translate", in: menu) { return action }
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        } while Date() < deadline
        if !sawMenu {
            log("menu-missing")
        } else if !sawReply {
            log("reply-missing")
        } else {
            log("action-missing")
        }
        throw Missing.menu
    }
    #endif

    private func timestampPoint(beside message: XCUIElement, in timeline: XCUIElement) throws -> XCUICoordinate {
        // A press on selectable text can show the system text-selection menu.
        // CompactMessageLayout places the timestamp beside or below the text.
        let pattern = "[0-9]{1,2}:[0-9]{2}.*"
        #if os(macOS)
        let predicate = NSPredicate(format: "label MATCHES %@ OR value MATCHES %@", pattern, pattern)
        #else
        let predicate = NSPredicate(format: "label MATCHES %@", pattern)
        #endif
        let times = timeline.staticTexts.matching(predicate)
        #if os(iOS)
        let deadline = Date().addingTimeInterval(30)
        #else
        let deadline = Date().addingTimeInterval(10)
        #endif
        var previous: CGRect?
        var settled: CGRect?
        repeat {
            let text = message.frame
            let frames = times.allElementsBoundByIndex.compactMap { element -> CGRect? in
                let time = element.frame
                let inline = time.minX >= text.maxX && abs(time.maxY - text.maxY) < 2
                let below = abs(time.minY - text.maxY - 2) < 3 &&
                    time.minX >= text.minX - 2 && time.maxX <= text.maxX + 2
                return (inline || below) && element.isHittable ? time : nil
            }
            // Hold the measured point. Looking up a time by its label again
            // can resolve to a different bubble sent in the same minute.
            let frame = frames.count == 1 ? frames.first : nil
            if let frame, previous == frame, message.isHittable {
                settled = frame
                break
            }
            previous = frame
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        } while Date() < deadline
        let frame = try XCTUnwrap(settled, "No stable timestamp beside the received message")
        #if os(macOS)
        // The app's frame can span more than the conversation window.
        // Anchor the click to the transcript that contained the timestamp.
        let origin = timeline.frame.origin
        return timeline.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX - origin.x, dy: frame.midY - origin.y))
        #else
        let origin = app.frame.origin
        return app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX - origin.x, dy: frame.midY - origin.y))
        #endif
    }
}

private extension XCUIElement {
    @MainActor
    func requireVisible(timeout: TimeInterval, line: UInt = #line) throws {
        let visible = wait(for: \.isHittable, toEqual: true, timeout: timeout)
        _ = try XCTUnwrap(visible ? self : nil, "Expected a visible control", line: line)
    }

    @MainActor
    func choose(line: UInt = #line) throws {
        try requireVisible(timeout: 20, line: line)
        #if os(macOS)
        click()
        #else
        tap()
        #endif
    }
}
