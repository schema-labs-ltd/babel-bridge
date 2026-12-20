import AVKit
import UIKit
import XCTest

extension XCUIApplication {
    /// The first element with this identifier or label, whatever its type.
    /// The iOS 26.5 simulator can report a different type for a SwiftUI
    /// element than its legacy attributes (a row as Button, text as Other, a
    /// menu action as PopUpButton), and iPad context menus differ from
    /// iPhone's, so a query for one type misses it. Images are left out: their
    /// labels name the symbol (every bubble has a "Reply" swipe arrow).
    func named(_ name: String) -> XCUIElement {
        descendants(matching: .any)
            .matching(NSPredicate(format: "(identifier == %@ OR label == %@) AND elementType != %@",
                                  name, name, NSNumber(value: XCUIElement.ElementType.image.rawValue)))
            .firstMatch
    }

    /// Freeze the visible point rather than querying a scrolling element
    /// again when XCTest synthesizes the gesture.
    func center(of element: XCUIElement) -> XCUICoordinate {
        let rect = element.frame
        let origin = frame.origin
        return coordinate(withNormalizedOffset: .zero)
            .withOffset(CGVector(dx: rect.midX - origin.x, dy: rect.midY - origin.y))
    }
}

extension XCUIElement {
    /// Press the message's non-selectable timestamp. Pressing the message
    /// itself can open text selection on iPad, and an arbitrary offset past
    /// the text can miss the timestamp as the feed finishes laying out.
    func pressBubble(in app: XCUIApplication) {
        guard wait(for: \.isHittable, toEqual: true, timeout: 10) else {
            return XCTFail("Message bubble is not on screen")
        }
        waitUntilStill()
        let text = frame
        let times = app.staticTexts.matching(NSPredicate(format: "label MATCHES %@", "[0-9]{1,2}:[0-9]{2}.*"))
        // CompactMessageLayout places the time immediately after this short
        // fixture message and aligns the bottom edges.
        guard let timestamp = times.allElementsBoundByIndex.first(where: {
            let time = $0.frame
            return time.minX >= text.maxX && abs(time.maxY - text.maxY) < 2 && $0.isHittable
        }) else {
            return XCTFail("Missing the timestamp beside the message\n\(app.debugDescription)")
        }
        // Press the centre of the timestamp we actually measured. Several
        // messages can have the same time label, and XCTest may otherwise
        // resolve a different element when the list finishes an update.
        app.center(of: timestamp).press(forDuration: 1.5)
        XCTAssertTrue(app.named("Reply").wait(for: \.isHittable, toEqual: true, timeout: 10),
                      "The long press must show the message menu\n\(app.debugDescription)")
    }

    /// Waits until the element has stayed put for half a second. A feed that
    /// is still settling on its latest message moves a bubble under a long
    /// press, which cancels it, as it would for a person's finger.
    func waitUntilStill(timeout: TimeInterval = 5) {
        var last = frame
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline {
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            let now = frame
            if now == last { return }
            last = now
        }
        XCTFail("The element was still moving when the gesture was due")
    }
}

@MainActor
final class ConversationTranslationUITests: XCTestCase {
    func testChatGalleryBrowsesPhotosAndVideosAndLoadsOlderMedia() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoChatGallery"]
        app.launch()
        let open = app.buttons["open-chat-gallery"]
        XCTAssertTrue(open.waitForExistence(timeout: 10))
        open.tap()
        let photo = app.buttons["gallery-item-chat-gallery-000"]
        XCTAssertTrue(photo.waitForExistence(timeout: 10))
        let grid = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        grid.name = "Chat gallery square photos and videos"
        grid.lifetime = .keepAlways
        add(grid)
        photo.tap()
        XCTAssertTrue(app.images["Full-screen photo"].waitForExistence(timeout: 5))
        // A tall grid can prefetch the older page before the first tap.
        // Require an exact caption for a real page boundary. Opening item
        // 074 below still exercises loading and displaying the last item.
        let position = app.staticTexts["gallery-position"]
        XCTAssertTrue(position.waitForExistence(timeout: 5))
        let expected = UIDevice.current.userInterfaceIdiom == .pad ? ["1 of 60+", "1 of 75"] : ["1 of 60+"]
        XCTAssertTrue(expected.contains(position.label), "Unexpected gallery position: \(position.label)")
        let fullPhoto = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        fullPhoto.name = "Full screen gallery photo with navigation"
        fullPhoto.lifetime = .keepAlways
        add(fullPhoto)
        app.images["Full-screen photo"].swipeLeft()
        let video = app.otherElements["gallery-video-player"].firstMatch
        XCTAssertTrue(video.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["gallery-position"].label.hasPrefix("2 of"))
        let playback = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        playback.name = "Full screen video inside chat gallery"
        playback.lifetime = .keepAlways
        add(playback)
        video.swipeLeft()
        XCTAssertTrue(app.images["Full-screen photo"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["gallery-position"].label.hasPrefix("3 of"))
        app.images["Full-screen photo"].swipeRight()
        XCTAssertTrue(video.waitForExistence(timeout: 5))
        app.buttons["Previous media"].tap()
        XCTAssertTrue(app.images["Full-screen photo"].waitForExistence(timeout: 5))
        app.buttons["Close photo"].tap()
        XCTAssertTrue(photo.waitForExistence(timeout: 5))
        let oldest = app.buttons["gallery-item-chat-gallery-074"]
        for _ in 0..<22 {
            if oldest.exists && oldest.isHittable { break }
            app.scrollViews.firstMatch.swipeUp()
        }
        XCTAssertTrue(oldest.waitForExistence(timeout: 10))
        oldest.tap()
        XCTAssertTrue(app.staticTexts["gallery-position"].label.hasPrefix("75 of 75"))
        app.buttons["Close photo"].tap()
        app.buttons["close-chat-gallery"].tap()
        XCTAssertTrue(open.waitForExistence(timeout: 5))
    }

    func testLostWhatsAppSessionOpensLinkingAndReturnsToInbox() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoRelinking"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Link WhatsApp"].waitForExistence(timeout: 10))
        XCTAssertTrue(app.images["whatsapp-link-qr"].waitForExistence(timeout: 8))
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Fresh WhatsApp linking flow after session removal"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        XCTAssertTrue(app.staticTexts["Link WhatsApp"].waitForNonExistence(timeout: 15))
        XCTAssertFalse(app.buttons["Connect translator"].exists)
    }
    func testVideoOpensFullScreenAndReturnsToTheSameMessage() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoVideo"]
        app.launch()
        // Tapping the bubble opens the shared player full screen and plays it.
        let video = app.named("Play video full screen")
        XCTAssertTrue(video.waitForExistence(timeout: 10))
        let caption = app.staticTexts["A sample video to try full screen and picture in picture."].firstMatch
        XCTAssertTrue(caption.waitForExistence(timeout: 5))
        video.tap()
        let player = app.descendants(matching: .any)["message-video-player"].firstMatch
        XCTAssertTrue(player.waitForExistence(timeout: 5), app.debugDescription)
        // Pause before rotating or collecting evidence. While playing, AVKit
        // hides the controls even while XCTest is synthesizing a tap on Close.
        let pause = player.buttons["Pause"].firstMatch
        let play = player.buttons["Play"].firstMatch
        if !pause.exists && !play.exists {
            player.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35)).tap()
        }
        if pause.wait(for: \.isHittable, toEqual: true, timeout: 3) {
            app.center(of: pause).tap()
        }
        let paused = play.waitForExistence(timeout: 3)
        player.waitUntilStill()
        XCTAssertGreaterThan(player.frame.width, app.frame.width * 0.95, app.debugDescription)
        XCTAssertGreaterThan(player.frame.height, app.frame.height * 0.95, app.debugDescription)
        XCTAssertFalse(caption.exists && caption.isHittable, "The player must cover the conversation")
        defer { XCUIDevice.shared.orientation = .portrait }
        if UIDevice.current.userInterfaceIdiom == .phone {
            XCUIDevice.shared.orientation = .landscapeLeft
            XCTAssertGreaterThan(app.frame.width, app.frame.height)
        }
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Video full screen"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        // Rotation can leave the paused player with its controls hidden. If
        // playback continued, let the first set hide before revealing Close.
        let done = app.buttons.matching(NSPredicate(format: "label IN %@", ["Done", "Close", "Exit Full Screen"])).firstMatch
        if (!paused && done.waitForNonExistence(timeout: 5)) || !done.exists || !done.isHittable {
            player.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.35)).tap()
        }
        guard (done.exists && done.isHittable) || done.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            return XCTFail("Missing the full-screen close control\n\(app.debugDescription)")
        }
        app.center(of: done).tap()
        XCTAssertTrue(player.waitForNonExistence(timeout: 5), app.debugDescription)
        XCTAssertTrue(caption.wait(for: \.isHittable, toEqual: true, timeout: 5),
                      "Closing the player must return to the same message\n\(app.debugDescription)")
    }

    // Playback now always starts in the full-screen player. Test both
    // immediate backgrounding and leaving after resuming playback.
    func testPlayingVideoStartsPictureInPictureWhenLeavingApp() throws {
        try checkAutomaticPictureInPicture(resumeFirst: true)
    }

    func testFullScreenVideoStartsPictureInPictureWhenLeavingApp() throws {
        try checkAutomaticPictureInPicture(resumeFirst: false)
    }

    private func checkAutomaticPictureInPicture(resumeFirst: Bool) throws {
        try XCTSkipUnless(AVPictureInPictureController.isPictureInPictureSupported(),
                          "AVKit reports that picture in picture is unavailable on this simulator/device")
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoVideo"]
        app.launch()
        let video = app.named("Play video full screen")
        XCTAssertTrue(video.waitForExistence(timeout: 10))
        // The bubble opens the player full screen and starts playback.
        video.tap()
        let pause = app.buttons["Pause"].firstMatch
        XCTAssertTrue(pause.waitForExistence(timeout: 5), app.debugDescription)
        if resumeFirst {
            pause.tap()
            let play = app.buttons["Play"].firstMatch
            XCTAssertTrue(play.waitForExistence(timeout: 5), app.debugDescription)
            play.tap()
            XCTAssertTrue(pause.waitForExistence(timeout: 5), app.debugDescription)
        }
        let appWidth = app.frame.width
        XCUIDevice.shared.press(.home)
        XCUIApplication(bundleIdentifier: "com.apple.Preferences").activate()
        // AVKit exposes the floating window in the originating application's tree.
        let pip = app.otherElements["PIPUIView"]
        XCTAssertTrue(pip.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertLessThan(pip.frame.width, appWidth * 0.75)
        let screenshot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        screenshot.name = "Video continues in picture in picture outside Babel Bridge"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        app.activate()
    }

    func testLiveEditChangesGetToGrrInUnifiedAndNormalViewsWithoutRelaunch() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoLiveEdits"]
        app.launch()
        XCTAssertTrue(app.staticTexts["Get"].firstMatch.waitForExistence(timeout: 5))
        let before = XCTAttachment(screenshot: app.screenshot())
        before.name = "Unified feed before incoming edit"
        before.lifetime = .keepAlways
        add(before)
        XCTAssertTrue(app.staticTexts["Grr"].firstMatch.waitForExistence(timeout: 15))
        XCTAssertFalse(app.staticTexts["Get"].exists)
        XCTAssertTrue(app.staticTexts["Edited"].firstMatch.exists)
        XCTAssertTrue(app.staticTexts["Get what?"].exists)
        let after = XCTAttachment(screenshot: app.screenshot())
        after.name = "Unified feed shows Grr and Edited without relaunch"
        after.lifetime = .keepAlways
        add(after)
        app.buttons["Open chat: Edit preview"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["Grr"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.staticTexts["Edited"].firstMatch.exists)
        XCTAssertFalse(app.staticTexts["Get"].exists)
        let chat = XCTAttachment(screenshot: app.screenshot())
        chat.name = "Normal conversation shows the same corrected message"
        chat.lifetime = .keepAlways
        add(chat)
    }

    func testLongPressReactionsUpdateUnifiedAndNormalViewsWithoutRelaunch() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoUnifiedFeed"]
        app.launch()
        let target = app.staticTexts["The new draft is ready."].firstMatch
        XCTAssertTrue(target.waitForExistence(timeout: 10))
        target.pressBubble(in: app)
        let heart = app.named("React with ❤️")
        XCTAssertTrue(heart.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertTrue(app.named("Reply").exists)
        XCTAssertTrue(app.named("More reactions").isHittable)
        let menu = XCTAttachment(screenshot: app.screenshot())
        menu.name = "Quick reactions and reply on message long press"
        menu.lifetime = .keepAlways
        add(menu)
        heart.tap()
        let dismissed = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.named("Reply"))
        XCTAssertEqual(XCTWaiter.wait(for: [dismissed], timeout: 5), .completed)
        XCTAssertTrue(app.descendants(matching: .any)["Reactions: ❤️, 1 in total"].firstMatch.waitForExistence(timeout: 5))
        let visibleGroup = try XCTUnwrap(app.buttons.matching(identifier: "Open chat: Studio team").allElementsBoundByIndex.first(where: { $0.isHittable }))
        visibleGroup.tap()
        XCTAssertTrue(app.descendants(matching: .any)["Reactions: ❤️, 1 in total"].firstMatch.waitForExistence(timeout: 5))
        target.pressBubble(in: app)
        app.named("React with 👍").tap()
        XCTAssertTrue(app.descendants(matching: .any)["Reactions: 👍, 1 in total"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertFalse(app.descendants(matching: .any)["Reactions: ❤️, 1 in total"].exists)
        target.pressBubble(in: app)
        app.named("More reactions").tap()
        let extra = app.named("React with 🎉")
        XCTAssertTrue(extra.waitForExistence(timeout: 5))
        extra.tap()
        XCTAssertTrue(app.descendants(matching: .any)["Reactions: 🎉, 1 in total"].firstMatch.waitForExistence(timeout: 5))
        app.buttons["Messages"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["Reactions: 🎉, 1 in total"].firstMatch.waitForExistence(timeout: 5))
        target.pressBubble(in: app)
        app.named("Remove reaction").tap()
        XCTAssertFalse(app.descendants(matching: .any)["Reactions: 🎉, 1 in total"].waitForExistence(timeout: 1))
        let result = XCTAttachment(screenshot: app.screenshot())
        result.name = "Unified feed updated after reaction removal without relaunch"
        result.lifetime = .keepAlways
        add(result)
    }

    func testGroupTranslationSwitchSavesAcrossUnifiedMessagesAndChatsAndKeepsPeopleOff() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoUnifiedFeed"]
        app.launch()
        let group = app.buttons["Open chat: Studio team"].firstMatch
        XCTAssertTrue(group.waitForExistence(timeout: 10))
        group.press(forDuration: 1)
        app.buttons["Conversation settings"].tap()
        let translation = app.switches["conversation-translation-enabled"].firstMatch
        XCTAssertTrue(translation.waitForExistence(timeout: 5))
        XCTAssertEqual(translation.value as? String, "0")
        translation.switches.firstMatch.tap()
        XCTAssertEqual(translation.value as? String, "1")
        XCTAssertTrue(app.staticTexts["Language"].waitForExistence(timeout: 3))
        app.buttons["Save"].tap()

        // Reopen the same group's setting from the unified feed.
        XCTAssertTrue(group.waitForExistence(timeout: 5))
        group.press(forDuration: 1)
        app.buttons["Conversation settings"].tap()
        XCTAssertTrue(translation.waitForExistence(timeout: 5))
        XCTAssertEqual(translation.value as? String, "1")
        app.buttons["Cancel"].tap()

        // Open the normal chat from the same feed and check the shared setting.
        group.tap()
        let header = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Studio team")).firstMatch
        XCTAssertTrue(header.waitForExistence(timeout: 5))
        header.tap()
        XCTAssertTrue(translation.waitForExistence(timeout: 5))
        XCTAssertEqual(translation.value as? String, "1")
        translation.switches.firstMatch.tap()
        XCTAssertEqual(translation.value as? String, "0")
        app.buttons["Save"].tap()
        app.buttons["Messages"].tap()

        let person = app.buttons["Open chat: Jordan"].firstMatch
        XCTAssertTrue(person.waitForExistence(timeout: 5))
        person.press(forDuration: 1)
        app.buttons["Conversation settings"].tap()
        XCTAssertTrue(translation.waitForExistence(timeout: 5))
        XCTAssertEqual(translation.value as? String, "0")
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Person translation remains off after changing a group"
        screenshot.lifetime = .keepAlways
        add(screenshot)
    }
}
