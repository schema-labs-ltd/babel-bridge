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
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        let latest = app.buttons["watch-reply-latest"]
        XCTAssertTrue(latest.waitForExistence(timeout: 15))
        let feed = XCTAttachment(screenshot: app.screenshot())
        feed.name = "Watch unified Messages"
        feed.lifetime = .keepAlways
        add(feed)
        latest.tap()
        XCTAssertTrue(app.staticTexts["Reply to Studio team"].waitForExistence(timeout: 5))
        app.buttons["Cancel"].tap()
        let older = app.buttons["watch-message-one"]
        for _ in 0..<12 {
            if older.exists, older.frame.minY >= 58, older.frame.maxY <= 220 { break }
            let down = older.exists && older.frame.minY < 58
            app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.4 : 0.8))
                .press(forDuration: 0.1, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: down ? 0.7 : 0.45)))
        }
        XCTAssertTrue(older.exists)
        older.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
            .press(forDuration: 0.1, thenDragTo: older.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5)))
        let reply = app.buttons["Reply"]
        XCTAssertTrue(reply.waitForExistence(timeout: 5))
        reply.tap()
        XCTAssertTrue(app.staticTexts["Reply to Jordan"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Shall we meet by the café at six?"].exists)
        let field = app.textFields["watch-reply-text"]
        XCTAssertTrue(field.exists)
        guard field.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            return XCTFail("The reply field is not available for input")
        }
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
}
