import XCTest

final class WatchReplyUITests: XCTestCase {
    @MainActor
    func testLiveLaunchWithUnavailablePhoneStaysOpen() async throws {
        let app = XCUIApplication()
        app.launch()
        let recovery = app.staticTexts["Keep your iPhone nearby and connected. Open Babel Bridge on it, then refresh."]
        XCTAssertTrue(recovery.waitForExistence(timeout: 30))
        // Include activation callbacks and the next live refresh, not just the
        // initial not-yet-activated state that appears before the first frame.
        try await Task.sleep(for: .seconds(20))
        XCTAssertEqual(app.state, .runningForeground)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Watch live launch without reachable phone"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }

    @MainActor
    func testUnifiedFeedLatestAndSpecificMessageReplies() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        let latest = app.buttons["watch-reply-latest"]
        XCTAssertTrue(latest.waitForExistence(timeout: 30))
        XCTAssertNotNil(interactionFrame(latest, in: app))
        let feed = XCTAttachment(screenshot: app.screenshot())
        feed.name = "Watch unified Messages"
        feed.lifetime = .keepAlways
        add(feed)
        // The first screenshot on a cold Watch can take several seconds.
        // Validate the row again after it, then perform one visible tap.
        guard tapVisible(latest, in: app) else { return XCTFail("Latest reply button is not ready") }
        let heading = app.staticTexts["Reply to Studio team"]
        XCTAssertTrue(heading.waitForExistence(timeout: 30))
        // Cancel is the last item in the reply ScrollView, below the
        // quoted message, editor and Send. Bring it onscreen before tapping.
        let cancel = app.buttons["Cancel"]
        guard tapVisible(cancel, in: app) else { return XCTFail("The Watch Cancel button is not ready") }
        XCTAssertTrue(heading.wait(for: \.exists, toEqual: false, timeout: 10))
        let older = app.buttons["watch-message-one"]
        guard let visible = interactionFrame(older, in: app, swipe: true) else {
            return XCTFail("No stable, visible swipe area on the older Watch message")
        }
        // Use the visible part of a tall row. Asking for a coordinate on
        // the offscreen portion can cause XCTest to scroll it again.
        let screen = app.frame
        func point(_ fraction: CGFloat) -> XCUICoordinate {
            app.coordinate(withNormalizedOffset: CGVector(
                dx: (visible.minX + visible.width * fraction - screen.minX) / screen.width,
                dy: (visible.midY - screen.minY) / screen.height
            ))
        }
        point(0.8).press(forDuration: 0.1, thenDragTo: point(0.25))
        let reply = app.buttons["Reply"]
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        reply.tap()
        XCTAssertTrue(app.staticTexts["Reply to Jordan"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Shall we meet by the café at six?"].exists)
        let field = app.textFields["watch-reply-text"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        XCTAssertNotNil(interactionFrame(field, in: app))
        let selected = XCTAttachment(screenshot: app.screenshot())
        selected.name = "Watch selected message reply"
        selected.lifetime = .keepAlways
        add(selected)
        guard tapVisible(field, in: app) else { return XCTFail("The Watch reply field is not ready") }
        // watchOS presents a separate editor after the tap returns. With a
        // hardware keyboard attached, only the editor controls may appear.
        let done = app.buttons["Done"].firstMatch
        let keyboard = app.keyboards.firstMatch
        let opened = Date().addingTimeInterval(25)
        while !keyboard.exists && !(done.exists && done.isHittable) {
            guard Date() < opened else { return XCTFail("The Watch reply editor did not open") }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        app.typeText("Thanks")
        let send = app.buttons["watch-send"]
        // The system editor can replace its controls after typing. Wait for
        // a usable Done control or for the editor to return the text itself.
        // Neither state alone proves the text reached the app.
        let finish = Date().addingTimeInterval(30)
        while Date() < finish {
            if done.exists && done.isEnabled && done.isHittable {
                done.tap()
                break
            }
            if send.exists && send.isEnabled && field.exists && !keyboard.exists &&
                (field.isHittable || send.isHittable) { break }
            let key = keyboard.keys["Done"].firstMatch
            if keyboard.exists && key.exists && key.isHittable && key.isEnabled {
                key.tap()
                break
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        XCTAssertTrue(send.waitForExistence(timeout: 20))
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        guard tapVisible(send, in: app) else { return XCTFail("The Watch Send button is not ready") }
        XCTAssertTrue(app.staticTexts["Message sent"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.buttons["OK"].exists)
        let confirmation = XCTAttachment(screenshot: app.screenshot())
        confirmation.name = "Watch reply sent"
        confirmation.lifetime = .keepAlways
        add(confirmation)
        app.buttons["OK"].tap()
        XCTAssertTrue(field.wait(for: \.exists, toEqual: false, timeout: 10))
    }

    @MainActor
    private func tapVisible(_ element: XCUIElement, in app: XCUIApplication) -> Bool {
        guard let frame = interactionFrame(element, in: app) else { return false }
        let screen = app.frame
        let visible = frame.intersection(screen.insetBy(dx: 0, dy: screen.height * 0.12))
        guard !visible.isEmpty && element.isHittable else { return false }
        app.coordinate(withNormalizedOffset: CGVector(
            dx: (visible.midX - screen.minX) / screen.width,
            dy: (visible.midY - screen.minY) / screen.height
        )).tap()
        return true
    }

    // A watchOS List can snap straight from one row to the next.
    // Check a stable, usable part of the row before scrolling further.
    @MainActor
    private func interactionFrame(_ element: XCUIElement, in app: XCUIApplication, swipe: Bool = false) -> CGRect? {
        let bounds = app.frame
        let target = bounds.insetBy(dx: 0, dy: bounds.height * 0.21).offsetBy(dx: 0, dy: bounds.height * 0.05)
        var previous: CGRect?
        var drags = 0
        var lastDown: Bool?
        var distance: CGFloat = 0.36
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline && app.state == .runningForeground {
            let frame = element.exists ? element.frame : nil
            if let frame, !frame.isEmpty {
                let visible = frame.intersection(target)
                let centered = target.contains(CGPoint(x: frame.midX, y: frame.midY))
                let canSwipe = visible.width >= bounds.width * 0.5 && visible.height >= 20
                if swipe ? canSwipe : (centered || bounds.contains(frame)) {
                    guard let last = previous, abs(last.minY - frame.minY) < 1, abs(last.maxY - frame.maxY) < 1 else {
                        previous = frame
                        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
                        continue
                    }
                    // A coordinate swipe acts directly on the visible strip.
                    // A tap uses XCTest's activation point and must be hittable.
                    if swipe { return visible }
                    if centered {
                        return element.wait(for: \.isHittable, toEqual: true, timeout: 10) ? frame : nil
                    }
                    if element.isHittable { return frame }
                }
            }
            guard drags < 12 else { return nil }
            drags += 1
            previous = nil
            let down = frame.map { !$0.isEmpty && $0.midY < target.minY } ?? false
            if let lastDown, down != lastDown { distance = max(0.12, distance * 0.5) }
            lastDown = down
            if swipe {
                // Only geometry from the synthetic fixture, never message text.
                print("Watch swipe probe \(drags): screen \(bounds), row \(frame ?? .zero), down \(down)")
            }
            let y: CGFloat = down ? 0.38 : 0.78
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y))
            let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: y + (down ? distance : -distance)))
            from.press(forDuration: 0.1, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.5)
        }
        return nil
    }
}
