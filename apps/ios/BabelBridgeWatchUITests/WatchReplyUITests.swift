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
        XCTAssertTrue(latest.waitForExistence(timeout: 15))
        XCTAssertTrue(positionForInteraction(latest, in: app))
        let feed = XCTAttachment(screenshot: app.screenshot())
        feed.name = "Watch unified Messages"
        feed.lifetime = .keepAlways
        add(feed)
        latest.tap()
        let heading = app.staticTexts["Reply to Studio team"]
        XCTAssertTrue(heading.waitForExistence(timeout: 15))
        app.buttons["Cancel"].tap()
        XCTAssertTrue(heading.wait(for: \.exists, toEqual: false, timeout: 10))
        let older = app.buttons["watch-message-one"]
        XCTAssertTrue(positionForInteraction(older, in: app, swipe: true))
        older.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: older.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5)))
        let reply = app.buttons["Reply"]
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        reply.tap()
        XCTAssertTrue(app.staticTexts["Reply to Jordan"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Shall we meet by the café at six?"].exists)
        let field = app.textFields["watch-reply-text"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        XCTAssertTrue(positionForInteraction(field, in: app))
        let selected = XCTAttachment(screenshot: app.screenshot())
        selected.name = "Watch selected message reply"
        selected.lifetime = .keepAlways
        add(selected)
        field.tap()
        // watchOS presents a separate editor after the tap returns. With a
        // hardware keyboard attached, only the editor controls may appear.
        let done = app.buttons["Done"].firstMatch
        guard app.keyboards.firstMatch.waitForExistence(timeout: 5)
                || done.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            return XCTFail("The Watch reply editor did not open")
        }
        app.typeText("Thanks")
        if done.exists { done.tap() }
        let send = app.buttons["watch-send"]
        XCTAssertTrue(send.waitForExistence(timeout: 5))
        XCTAssertTrue(send.wait(for: \.isEnabled, toEqual: true, timeout: 5))
        send.tap()
        XCTAssertTrue(app.staticTexts["Message sent"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["OK"].exists)
        let confirmation = XCTAttachment(screenshot: app.screenshot())
        confirmation.name = "Watch reply sent"
        confirmation.lifetime = .keepAlways
        add(confirmation)
        app.buttons["OK"].tap()
        XCTAssertFalse(app.textFields["watch-reply-text"].exists)
    }

    // The reply sheet can expose its controls before their frames settle.
    // Asking watchOS for a hit point on an offscreen control fails the test
    // immediately. Move its centre into view first. A tall message need
    // not fit in its entirety for the horizontal swipe to work.
    @MainActor
    private func positionForInteraction(_ element: XCUIElement, in app: XCUIApplication, swipe: Bool = false) -> Bool {
        let bounds = app.frame
        // Keep the swipe's exact midpoint below the navigation bar. A tap
        // can also use a visible edge control's own activation point.
        let target = bounds.insetBy(dx: 8, dy: bounds.height * 0.21).offsetBy(dx: 0, dy: bounds.height * 0.05)
        var previous: CGRect?
        var drags = 0
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline {
            let frame = element.exists ? element.frame : nil
            if let frame, !frame.isEmpty {
                let centered = target.contains(CGPoint(x: frame.midX, y: frame.midY))
                if centered || (!swipe && bounds.contains(frame)) {
                    guard let last = previous, abs(last.midY - frame.midY) < 1 else {
                        previous = frame
                        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
                        continue
                    }
                    if centered {
                        return element.wait(for: \.isHittable, toEqual: true, timeout: 10)
                    }
                    if element.isHittable { return true }
                }
            }
            guard drags < 12 else { return false }
            drags += 1
            previous = nil
            let down = frame.map { !$0.isEmpty && $0.midY < target.minY } ?? false
            let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.38 : 0.78))
            // Lifting while moving can fling a whole screen past the row in
            // either direction. Move less than the target region's height
            // and stop before releasing so the next probe sees that scroll.
            let to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.74 : 0.42))
            from.press(forDuration: 0.1, thenDragTo: to, withVelocity: .default, thenHoldForDuration: 0.5)
        }
        return false
    }
}
