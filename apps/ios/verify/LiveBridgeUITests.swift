import Foundation
import XCTest

// The runner supplies throwaway connection settings. Use the real setup
// screen so the shipping app never needs a test flag or a password argument.
@MainActor
final class LiveBridgeUITests: XCTestCase {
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
        XCTAssertTrue(address.waitForExistence(timeout: 30))
        address.choose()
        // Return moves the real form to the password, scrolling it above
        // the iPhone keyboard if necessary.
        address.typeText(url.absoluteString + "\n")
        let secure = app.secureTextFields.firstMatch
        secure.choose()
        secure.typeText(password)
        secure.typeText("\n")
        log("authentication")
        openChats()
        log("chats")
        // The Messages feed also contains the contact names.
        XCTAssertTrue(app.buttons["Groups"].firstMatch.waitForExistence(timeout: 15))
        for contact in ["Family", "Sam", "Lucía"] {
            XCTAssertTrue(named(contact).wait(for: \.isHittable, toEqual: true, timeout: 15))
        }
        named("Lucía").choose()
        let timeline = try conversationTimeline()
        XCTAssertTrue(named(source, in: timeline).waitForExistence(timeout: 20))
        log("first-send")
        send("Before restart", in: timeline)
        log("translation")
        // Loading a chat with translation already enabled queues the text
        // automatically and can remove Translate from the message menu.
        #if os(iOS)
        dismissKeyboard(in: timeline)
        #endif
        enableTranslation()
        let transcript = try conversationTimeline()
        try translate(in: transcript)

        // A separate loopback listener checks the stored send and translation
        // before stopping the server. No app process or UI state is reset.
        log("restart")
        var request = URLRequest(url: restart, timeoutInterval: 100)
        request.httpMethod = "POST"
        request.setValue("Bearer \(password)", forHTTPHeaderField: "Authorization")
        let (_, response) = try await URLSession.shared.data(for: request)
        XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 204)
        log("recovery")
        XCTAssertEqual(app.state, .runningForeground)
        // Another session sent this to the new process. It must arrive
        // without user input or another launch, even if the cache is warm.
        XCTAssertTrue(named("Server online", in: transcript).wait(for: \.isHittable, toEqual: true, timeout: 40))
        XCTAssertTrue(named("Before restart", in: transcript).wait(for: \.isHittable, toEqual: true, timeout: 15))
        send("After restart", in: transcript)
        XCTAssertEqual(app.state, .runningForeground)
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
        // SwiftUI exposes some text and menu items as Other or PopUpButton.
        // A symbol with the same label is not an action.
        let image = NSNumber(value: XCUIElement.ElementType.image.rawValue)
        return (container ?? app).descendants(matching: .any)
            .matching(NSPredicate(format: "elementType != %@", image))
            .matching(namePredicate(name)).firstMatch
    }

    private func conversationTimeline() throws -> XCUIElement {
        // On Mac the sidebar can also show the newest text as a chat
        // preview. Only the transcript scrolls above the message editor.
        let editor = app.textViews["message-composer-input"].firstMatch
        XCTAssertTrue(editor.wait(for: \.isHittable, toEqual: true, timeout: 20))
        let input = editor.frame
        let views = app.scrollViews.allElementsBoundByIndex.filter {
            let frame = $0.frame
            return frame.minX <= input.midX && frame.maxX >= input.midX &&
                frame.midY < input.minY && frame.height > input.height
        }
        return try XCTUnwrap(views.max(by: { $0.frame.height < $1.frame.height }))
    }

    private func openChats() {
        let choices = ["Don’t Allow", "Don't Allow"] as NSArray
        #if os(iOS)
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let deny = NSPredicate(format: "label IN %@", choices)
        #else
        let system = XCUIApplication(bundleIdentifier: "com.apple.UserNotificationCenter")
        let deny = NSPredicate(format: "label IN %@ OR title IN %@", choices, choices)
        #endif
        let decline = system.buttons.matching(deny).firstMatch
        let chats = app.buttons.matching(namePredicate("Chats")).firstMatch
        // AppSession publishes the feed before requesting Siri and notification
        // permissions and connecting live events. Allow late prompts even if
        // the toolbar is already visible. Some unsigned hosts ask for neither.
        let deadline = Date().addingTimeInterval(60)
        var readySince: Date?
        while Date() < deadline {
            if system.state != .notRunning && decline.exists && decline.isHittable {
                decline.choose()
                readySince = nil
                #if os(macOS)
                if app.state == .runningBackground { app.activate() }
                #endif
            } else if app.state == .runningForeground && chats.exists && chats.isHittable {
                if let readySince {
                    if Date().timeIntervalSince(readySince) >= 8 {
                        chats.choose()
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
        XCTFail("The Chats button did not become ready after sign-in")
    }

    #if os(iOS)
    private func dismissKeyboard(in timeline: XCUIElement) {
        let keyboard = app.keyboards.firstMatch
        guard keyboard.exists else { return }
        // Use the timeline's downward dismissal gesture, including on short
        // conversations where the scroll view itself cannot scroll.
        let start = timeline.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 100)))
        XCTAssertTrue(keyboard.wait(for: \.exists, toEqual: false, timeout: 10))
    }
    #endif

    private func enableTranslation() {
        #if os(iOS)
        func toggle(_ value: String) -> XCUIElement {
            app.buttons.matching(NSPredicate(format: "identifier == %@ AND value == %@",
                                             "toggle-translation", value)).firstMatch
        }
        toggle("Off").choose()
        let enabled = toggle("On")
        #else
        app.buttons.matching(namePredicate("Turn translation on")).firstMatch.choose()
        let enabled = app.buttons.matching(namePredicate("Turn translation off")).firstMatch
        #endif
        XCTAssertTrue(enabled.wait(for: \.isHittable, toEqual: true, timeout: 15))
    }

    private func send(_ text: String, in timeline: XCUIElement) {
        let editor = app.textViews["message-composer-input"].firstMatch
        editor.choose()
        editor.typeText(text)
        app.buttons.matching(namePredicate("Send message")).firstMatch.choose()
        let bubble = named(text, in: timeline)
        XCTAssertTrue(bubble.wait(for: \.isHittable, toEqual: true, timeout: 25))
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
        XCTFail("No read indicator appeared beside the new message")
    }

    private func translate(in timeline: XCUIElement) throws {
        let message = named(source, in: timeline)
        XCTAssertTrue(message.wait(for: \.isHittable, toEqual: true, timeout: 15))
        let point = try timestampPoint(beside: message, in: timeline)
        #if os(macOS)
        point.rightClick()
        app.menuItems.matching(namePredicate("Translate")).firstMatch.choose()
        #else
        point.press(forDuration: 1.5)
        named("Translate").choose()
        #endif
        guard named("[Spanish → English] \(source)", in: timeline)
            .wait(for: \.isHittable, toEqual: true, timeout: 20) else {
            return XCTFail("Translated text did not appear in the conversation")
        }
        log("translated")
    }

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
        let deadline = Date().addingTimeInterval(10)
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
        let origin = app.frame.origin
        return app.coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: frame.midX - origin.x, dy: frame.midY - origin.y))
    }
}

private extension XCUIElement {
    @MainActor
    func choose(line: UInt = #line) {
        XCTAssertTrue(wait(for: \.isHittable, toEqual: true, timeout: 20), line: line)
        #if os(macOS)
        click()
        #else
        tap()
        #endif
    }
}
