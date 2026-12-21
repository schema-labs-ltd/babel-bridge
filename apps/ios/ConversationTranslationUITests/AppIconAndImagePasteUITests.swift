import AVKit
import UIKit
import XCTest

@MainActor
final class AppIconUITests: XCTestCase {
    func testIconPickerChangesHomeScreenPersistsAndRestoresOriginal() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        openPicker(in: app)
        // A failed iPad iteration can leave this icon selected. Make the
        // first test change real even when the simulator keeps that state.
        if app.buttons["app-icon-neonOrbit"].value as? String == "Selected" {
            choose("original", in: app)
        }
        choose("neonOrbit", in: app)
        let picker = XCTAttachment(screenshot: app.screenshot())
        picker.name = "App icon gallery with Neon Orbit selected"
        picker.lifetime = .keepAlways
        add(picker)
        XCUIDevice.shared.press(.home)
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let icon = springboard.icons["Babel Bridge"].firstMatch
        XCTAssertTrue(icon.waitForExistence(timeout: 15))
        XCTAssertTrue(icon.wait(for: \.isHittable, toEqual: true, timeout: 5))
        let home = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        home.name = "Alternate icon on the Home Screen"
        home.lifetime = .keepAlways
        add(home)
        app.terminate()
        app.launch()
        openPicker(in: app)
        XCTAssertEqual(app.buttons["app-icon-neonOrbit"].value as? String, "Selected")
        choose("sunrise", in: app)
        choose("original", in: app)
    }

    private func openPicker(in app: XCUIApplication) {
        let settings = app.buttons["Settings"].firstMatch
        XCTAssertTrue(settings.waitForExistence(timeout: 10), app.debugDescription)
        settings.tap()
        let row = app.buttons["app-icon-settings"].firstMatch
        for _ in 0..<5 {
            if row.exists && row.isHittable { break }
            app.swipeUp()
        }
        XCTAssertTrue(row.waitForExistence(timeout: 5), app.debugDescription)
        row.tap()
        XCTAssertTrue(app.buttons["app-icon-original"].waitForExistence(timeout: 5))
    }

    private func choose(_ icon: String, in app: XCUIApplication) {
        let choice = app.buttons["app-icon-\(icon)"]
        guard choice.waitForExistence(timeout: 5),
              choice.wait(for: \.isEnabled, toEqual: true, timeout: 15) else {
            return XCTFail("Icon picker did not become ready for \(icon)")
        }
        choice.waitUntilStill()
        choice.tap()
        // Short waitForExistence timeouts collect full failure diagnostics
        // while SpringBoard starts. One cold snapshot took 56 seconds.
        // Confirm the change once and wait for both processes to finish.
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let confirmation = springboard.alerts.buttons["OK"].firstMatch
        guard confirmation.wait(for: \.isHittable, toEqual: true, timeout: 90) else {
            return XCTFail("Missing the Home Screen icon confirmation")
        }
        // SpringBoard can expose OK during its presentation animation.
        // Wait for the same stable frame as the picker, then tap only once.
        confirmation.waitUntilStill()
        guard confirmation.isEnabled && confirmation.isHittable else {
            return XCTFail("Home Screen icon confirmation is not ready for \(icon)")
        }
        confirmation.tap()
        guard confirmation.wait(for: \.exists, toEqual: false, timeout: 15) else {
            return XCTFail("Home Screen icon confirmation remained open for \(icon)")
        }
        let selected = XCTNSPredicateExpectation(predicate: NSPredicate(format: "value == %@", "Selected"),
                                                  object: choice)
        wait(for: [selected], timeout: 15)
        XCTAssertEqual(choice.value as? String, "Selected", app.debugDescription)
        XCTAssertTrue(choice.wait(for: \.isEnabled, toEqual: true, timeout: 15))
        XCTAssertFalse(app.alerts["Couldn’t change icon"].exists)
    }
}

@MainActor
final class SettingsLinkUITests: XCTestCase {
    func testWhatsNewIsAvailableFromSettings() {
        let app = XCUIApplication()
        app.launchArguments = ["-demo"]
        app.launch()
        let settings = app.buttons["Settings"].firstMatch
        XCTAssertTrue(settings.wait(for: \.isHittable, toEqual: true, timeout: 10))
        settings.tap()

        // Check the real link without opening a browser or loading an external page.
        let link = app.descendants(matching: .any)["whats-new-link"].firstMatch
        guard link.wait(for: \.isHittable, toEqual: true, timeout: 10) else {
            return XCTFail("What’s new must be reachable in Settings")
        }
        XCTAssertEqual(link.label, "What’s new")
    }
}

@MainActor
final class ImagePasteUITests: XCTestCase {
    func testPastedImagesCanBeReviewedCancelledAndSentWithoutLosingDraft() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoChatGallery", "-demoClipboardImage"]
        app.launch()
        let editor = app.textViews["message-composer-input"].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 10))
        // Tap where the caret goes, as paste(into:in:) does: on iPad a tap on
        // the middle of the wide composer leaves it without keyboard focus.
        editor.coordinate(withNormalizedOffset: CGVector(dx: 0.03, dy: 0.5)).tap()
        editor.typeText("Keep my draft")
        paste(into: editor, in: app)
        XCTAssertTrue(app.navigationBars["Send 2 photos"].waitForExistence(timeout: 5), app.debugDescription)
        let preview = XCTAttachment(screenshot: app.screenshot())
        preview.name = "Two pasted images in review before sending"
        preview.lifetime = .keepAlways
        add(preview)
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(app.navigationBars["Send 2 photos"].waitForNonExistence(timeout: 5))
        XCTAssertEqual(editor.value as? String, "Keep my draft")
        paste(into: editor, in: app)
        XCTAssertTrue(app.navigationBars["Send 2 photos"].waitForExistence(timeout: 5))
        let caption = app.textFields["Add a caption"].firstMatch
        XCTAssertTrue(caption.waitForExistence(timeout: 5), app.debugDescription)
        caption.tap()
        caption.typeText("Pasted photo caption")
        app.buttons["Send"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Pasted photo caption")).firstMatch.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(editor.value as? String, "Keep my draft")
        let sent = XCTAttachment(screenshot: app.screenshot())
        sent.name = "Pasted photos sent while original text draft remains"
        sent.lifetime = .keepAlways
        add(sent)
    }

    func testOrdinaryMultilineTextPasteStillWorks() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoChatGallery", "-demoClipboardText"]
        app.launch()
        let editor = app.textViews["message-composer-input"].firstMatch
        XCTAssertTrue(editor.waitForExistence(timeout: 10))
        paste(into: editor, in: app)
        let pasted = XCTNSPredicateExpectation(
            predicate: NSPredicate(format: "value == %@", "Copied text\nsecond line"), object: editor
        )
        wait(for: [pasted], timeout: 10)
        XCTAssertEqual(editor.value as? String, "Copied text\nsecond line")
        XCTAssertFalse(app.navigationBars["Send photo"].exists)
        let pastedText = XCTAttachment(screenshot: app.screenshot())
        pastedText.name = "Ordinary multiline text paste remains supported"
        pastedText.lifetime = .keepAlways
        add(pastedText)
        app.buttons["Send message"].tap()
        XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Copied text", "second line")).firstMatch.waitForExistence(timeout: 10), app.debugDescription)
        XCTAssertEqual(editor.value as? String, "")
    }

    func testUnifiedMessagesAlsoAcceptPastedImages() throws {
        let app = XCUIApplication()
        app.launchArguments = ["-demo", "-demoUnifiedFeed", "-demoClipboardImage"]
        app.launch()
        XCTAssertTrue(app.staticTexts["The new draft is ready."].firstMatch.waitForExistence(timeout: 15))
        let editor = app.textViews["message-composer-input"].firstMatch
        guard editor.waitForExistence(timeout: 15),
              editor.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            return XCTFail("Missing unified composer\n\(app.debugDescription)")
        }
        paste(into: editor, in: app)
        XCTAssertTrue(app.navigationBars["Send 2 photos"].waitForExistence(timeout: 5), app.debugDescription)
        let screenshot = XCTAttachment(screenshot: app.screenshot())
        screenshot.name = "Pasted images capture the unified message destination"
        screenshot.lifetime = .keepAlways
        add(screenshot)
        app.buttons["Cancel"].firstMatch.tap()
        XCTAssertTrue(editor.waitForExistence(timeout: 5))
    }

    private func paste(into editor: XCUIElement, in app: XCUIApplication) {
        // Empty editors expose the menu at the caret; with a draft, press after the text.
        let empty = (editor.value as? String ?? "").isEmpty
        editor.waitUntilStill()
        let caret = editor.coordinate(withNormalizedOffset: CGVector(dx: empty ? 0.03 : 0.85, dy: 0.5))
        caret.tap()
        // Returning from the review sheet can restore focus. A tap at an
        // existing caret already opens the menu; pressing again closes it.
        let paste = app.named("Paste")
        if !paste.waitForExistence(timeout: 1) {
            editor.waitUntilStill()
            caret.press(forDuration: 1.2)
        }
        guard paste.wait(for: \.isHittable, toEqual: true, timeout: 5) else {
            return XCTFail("Missing Paste in the editor menu\n\(app.debugDescription)")
        }
        paste.tap()
    }

}
