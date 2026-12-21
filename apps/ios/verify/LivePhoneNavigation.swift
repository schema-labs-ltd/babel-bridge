import Foundation
import XCTest

@MainActor
struct LivePhoneNavigation {
    private enum Missing: Error { case permission, feed, heading, detail }

    let app: XCUIApplication
    let log: (String) -> Void

    private let contacts = ["Sam", "Family", "Lucía"]
    private var headings: XCUIElementQuery {
        let labels = contacts.map { "Open chat: \($0)" }
        return app.buttons.matching(NSPredicate(format: "label IN %@", labels as NSArray))
    }

    func openConversation() throws {
        try declinePermissions()
        log("navigation")
        guard headings.firstMatch.waitForExistence(timeout: 45) else {
            log("feed-empty")
            throw Missing.feed
        }
        log("feed-loaded")

        // Messages opens at the bottom. Earlier headings can be offscreen
        // or not built yet by the lazy stack. Only move if one is missing.
        var unseen = Set(contacts)
        var moves = 0
        while !unseen.isEmpty {
            let deadline = Date().addingTimeInterval(12)
            repeat {
                for name in contacts where unseen.contains(name) {
                    if visibleHeading(name) != nil { unseen.remove(name) }
                }
                if unseen.isEmpty { break }
                RunLoop.current.run(until: Date().addingTimeInterval(0.5))
            } while Date() < deadline
            if unseen.isEmpty { break }
            guard moves < 4 else {
                log("feed-incomplete")
                throw Missing.feed
            }
            try scroll(earlier: true)
            moves += 1
        }
        log("contacts")

        // Reacquire the intended heading after any scrolling. Don't retain
        // an element or point that may now belong to another chat.
        while true {
            if let point = try settledHeading() {
                log("heading-tap")
                point.tap()
                break
            }
            guard moves > 0 else {
                log("heading-unavailable")
                throw Missing.heading
            }
            try scroll(earlier: false)
            moves -= 1
        }
        // The feed also has the message and a composer. Only the normal
        // conversation has the gallery button.
        guard app.buttons["open-chat-gallery"].firstMatch.waitForExistence(timeout: 30) else {
            log("detail-missing")
            throw Missing.detail
        }
        log("conversation")
    }

    private func visibleHeading(_ name: String) -> CGRect? {
        let screen = app.frame
        let buttons = app.buttons.matching(NSPredicate(format: "label == %@", "Open chat: \(name)"))
        var lowest: CGRect?
        for button in buttons.allElementsBoundByIndex where button.isHittable && button.isEnabled {
            let rect = button.frame
            guard !rect.isEmpty, screen.contains(rect) else { continue }
            // The same chat can head several sections and have a pinned copy.
            if let lowest, lowest.midY >= rect.midY { continue }
            lowest = rect
        }
        return lowest
    }

    private func settledHeading() throws -> XCUICoordinate? {
        let deadline = Date().addingTimeInterval(45)
        var previous: CGRect?
        var absent = false
        repeat {
            if previous != nil { try requireUncoveredFeed() }
            let frame = visibleHeading("Lucía")
            if let frame, frame == previous {
                let origin = app.frame.origin
                return app.coordinate(withNormalizedOffset: .zero)
                    .withOffset(CGVector(dx: frame.midX - origin.x, dy: frame.midY - origin.y))
            }
            // Allow the lazy stack to finish laying out a new viewport.
            if frame == nil && absent { return nil }
            absent = frame == nil
            previous = frame
            RunLoop.current.run(until: Date().addingTimeInterval(0.5))
        } while Date() < deadline
        log("heading-unavailable")
        throw Missing.heading
    }

    private func scroll(earlier: Bool) throws {
        let feed = app.scrollViews.firstMatch
        guard feed.exists else { throw Missing.feed }
        try requireUncoveredFeed()
        log(earlier ? "feed-earlier" : "feed-later")
        let start = feed.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: earlier ? 0.35 : 0.65))
        let end = feed.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: earlier ? 0.65 : 0.35))
        start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .default, thenHoldForDuration: 0.5)
    }

    private func requireUncoveredFeed() throws {
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        guard !system.alerts.firstMatch.exists, !app.alerts.firstMatch.exists,
              app.state == .runningForeground else {
            log("feed-covered")
            throw Missing.feed
        }
    }

    private func declinePermissions() throws {
        let choices = ["Don’t Allow", "Don't Allow"] as NSArray
        let system = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let chats = headings.firstMatch
        let deny = NSPredicate(format: "label IN %@", choices)
        var declines = 0
        var readySince: Date?
        var deadline = Date().addingTimeInterval(90)
        // Siri and notifications can appear after the feed. Give each
        // prompt its own window and stop scanning once both are declined.
        while declines < 2 {
            guard app.state != .notRunning else {
                log("app-exited")
                throw Missing.feed
            }
            guard Date() < deadline else {
                if app.state != .runningForeground { log("app-inactive") }
                if system.alerts.firstMatch.exists { log("system-alert") }
                if app.alerts.firstMatch.exists { log("app-alert") }
                if app.secureTextFields.firstMatch.exists { log("setup-still-open") }
                if app.staticTexts["Connecting securely…"].firstMatch.exists { log("connecting") }
                log(chats.exists ? "chats-blocked" : "chats-missing")
                throw Missing.feed
            }
            let alert = system.alerts.firstMatch.exists ? system.alerts.firstMatch : app.alerts.firstMatch
            if alert.exists {
                if alert.staticTexts["Couldn’t connect"].firstMatch.exists {
                    log("connection-alert")
                    throw Missing.feed
                }
                let decline = alert.buttons.matching(deny).firstMatch
                guard decline.wait(for: \.isHittable, toEqual: true, timeout: 20),
                      decline.isEnabled else { throw Missing.permission }
                decline.tap()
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
    }
}
