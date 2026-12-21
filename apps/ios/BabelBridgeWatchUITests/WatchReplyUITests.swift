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
        // Finish the live session here so the demo launch does not have
        // to terminate the previous process within its launch timeout.
        app.terminate()
        XCTAssertTrue(app.wait(for: .notRunning, timeout: 30))
    }

    @MainActor
    func testUnifiedFeedLatestAndSpecificMessageReplies() {
        continueAfterFailure = false
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        XCTAssertTrue(app.wait(for: .runningForeground, timeout: 60))
        let latest = app.buttons.matching(identifier: "watch-reply-latest").firstMatch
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
        guard heading.waitForExistence(timeout: 30) else {
            let state = app.state
            guard state == .runningForeground else {
                return XCTFail("Latest reply heading missing (state \(state.rawValue))")
            }
            let hasCancel = app.buttons["Cancel"].exists
            let hasField = app.textFields["watch-reply-text"].exists
            return XCTFail("Latest reply heading missing (state \(state.rawValue), " +
                "latest \(latest.exists), cancel \(hasCancel), field \(hasField))")
        }
        // Reply sheet controls are in a ScrollView. XCTest's element tap
        // scrolls them into view and computes a hit point, including Cancel
        // at the bottom. Waiting for an onscreen point first can stall here.
        let cancel = app.buttons["Cancel"]
        XCTAssertTrue(cancel.waitForExistence(timeout: 15))
        XCTAssertTrue(cancel.isEnabled)
        cancel.tap()
        XCTAssertTrue(heading.wait(for: \.exists, toEqual: false, timeout: 10))
        let older = app.buttons.matching(identifier: "watch-message-one").firstMatch
        guard let visible = interactionFrame(older, in: app, for: .swipe) else {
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
        // Expose the trailing action without committing a full swipe.
        point(0.8).press(forDuration: 0.1, thenDragTo: point(0.42), withVelocity: .slow, thenHoldForDuration: 0.3)
        let reply = app.buttons["Reply"].firstMatch
        XCTAssertTrue(reply.waitForExistence(timeout: 10))
        guard tapRevealedReply(reply, over: visible, in: app) else {
            return XCTFail("Reply did not settle on the older Watch message")
        }
        XCTAssertTrue(app.staticTexts["Reply to Jordan"].waitForExistence(timeout: 15))
        XCTAssertTrue(app.staticTexts["Shall we meet by the café at six?"].exists)
        let field = app.textFields["watch-reply-text"]
        XCTAssertTrue(field.waitForExistence(timeout: 10))
        XCTAssertNotNil(interactionFrame(field, in: app, for: .replyField))
        let selected = XCTAttachment(screenshot: app.screenshot())
        selected.name = "Watch selected message reply"
        selected.lifetime = .keepAlways
        add(selected)
        guard tapReplyField(field, in: app) else {
            return XCTFail("The Watch reply field did not settle in a usable position")
        }
        // watchOS presents a separate editor after the tap returns. With a
        // hardware keyboard attached, only the editor controls may appear.
        let done = app.buttons["Done"].firstMatch
        let keyboard = app.keyboards.firstMatch
        let editorDeadline = Date().addingTimeInterval(90)
        while true {
            guard app.state != .notRunning else {
                return XCTFail("Watch app exited before the reply editor opened")
            }
            let hasKeyboard = keyboard.exists
            let hasDone = !hasKeyboard && done.exists
            let doneHittable = hasDone && done.isHittable
            // A snapshot requested before the deadline can arrive after it.
            guard Date() < editorDeadline else {
                let state = app.state
                if state == .runningForeground && app.launchArguments.contains("-demo") {
                    let screenshot = XCTAttachment(screenshot: app.screenshot())
                    screenshot.name = "Watch demo reply editor timeout"
                    add(screenshot)
                }
                let controls = hasKeyboard ? "keyboard present" :
                    "keyboard absent, Done exists \(hasDone), Done hittable \(doneHittable)"
                return XCTFail("Watch editor timed out (state \(state.rawValue), \(controls))")
            }
            if hasKeyboard || doneHittable { break }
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
        send.tap()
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

    // A screenshot can outlast sheet layout. Recheck the actual field center
    // to avoid using a potentially stale XCTest activation point.
    @MainActor
    private func tapReplyField(_ field: XCUIElement, in app: XCUIApplication) -> Bool {
        guard let frame = interactionFrame(field, in: app, for: .replyField) else { return false }
        let screen = app.frame
        app.coordinate(withNormalizedOffset: CGVector(
            dx: (frame.midX - screen.minX) / screen.width,
            dy: (frame.midY - screen.minY) / screen.height
        )).tap()
        return true
    }

    private func interactionBand(_ bounds: CGRect) -> CGRect {
        bounds.insetBy(dx: 0, dy: bounds.height * 0.21).offsetBy(dx: 0, dy: bounds.height * 0.05)
    }

    // Scrolling or targeting the transient swipe button through XCTest's
    // element tap can dismiss it. Only tap a settled action on the chosen row.
    @MainActor
    private func tapRevealedReply(_ reply: XCUIElement, over row: CGRect, in app: XCUIApplication) -> Bool {
        let screen = app.frame
        let band = interactionBand(screen)
        let deadline = Date().addingTimeInterval(10)
        var previous: CGRect?
        while Date() < deadline && app.state == .runningForeground {
            if reply.exists && reply.isEnabled && reply.isHittable {
                let frame = reply.frame
                let center = CGPoint(x: frame.midX, y: frame.midY)
                if previous == frame && !frame.isEmpty &&
                    frame.minX >= band.minX && frame.maxX <= band.maxX &&
                    frame.minY >= band.minY && frame.maxY <= band.maxY &&
                    row.contains(center) && center.x > row.midX {
                    app.coordinate(withNormalizedOffset: CGVector(
                        dx: (center.x - screen.minX) / screen.width,
                        dy: (center.y - screen.minY) / screen.height
                    )).tap()
                    return true
                }
                previous = frame
            } else {
                previous = nil
            }
            RunLoop.current.run(until: Date().addingTimeInterval(0.25))
        }
        return false
    }

    private enum Interaction { case latest, swipe, replyField }

    // A watchOS List can snap straight from one row to the next.
    // Check a stable, usable part of the row before scrolling further.
    @MainActor
    private func interactionFrame(
        _ element: XCUIElement, in app: XCUIApplication, for action: Interaction = .latest
    ) -> CGRect? {
        let swipe = action == .swipe
        let bounds = app.frame
        let target = interactionBand(bounds)
        var previous: CGRect?
        var drags = 0
        var lastDown: Bool?
        var distance: CGFloat = 0.36
        let deadline = Date().addingTimeInterval(60)
        while Date() < deadline && app.state == .runningForeground {
            let frame = element.exists ? element.frame : nil
            if let frame, !frame.isEmpty {
                let visible = frame.intersection(target)
                let center = CGPoint(x: frame.midX, y: frame.midY)
                let centered = target.contains(center)
                // The 56-point Reply action is centered on the whole row,
                // even when only a strip of that row is currently visible.
                let actionHeight: CGFloat = 56
                let canSwipe = visible.width >= bounds.width * 0.5 && visible.height >= actionHeight &&
                    target.insetBy(dx: 0, dy: actionHeight / 2).contains(center)
                if action == .replyField {
                    // Keep a usable area around the true center even if a
                    // portion of this ScrollView control is clipped.
                    if visible.width >= 20 && visible.height >= 20 &&
                        visible.insetBy(dx: 8, dy: 8).contains(center) {
                        guard element.isEnabled else { return nil }
                        if previous == frame { return element.isHittable ? frame : nil }
                        guard element.wait(for: \.isHittable, toEqual: true, timeout: 10) else { return nil }
                        previous = frame
                        RunLoop.current.run(until: Date().addingTimeInterval(0.25))
                        continue
                    }
                } else if swipe ? canSwipe : (centered || bounds.contains(frame)) {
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
            let down = frame.map { !$0.isEmpty && $0.midY < (action == .latest ? target.minY : target.midY) } ?? false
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
