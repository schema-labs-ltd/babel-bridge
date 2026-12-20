import XCTest
@testable import WhatsAppTranslator

final class PushRegistrationTests: XCTestCase {
    @MainActor
    func testResumeRechecksPendingPermissionAndStopsAfterRegistration() async {
        let recovery = PushRegistrationRecovery()
        var requests = 0
        var uploads = 0
        var allowed = false
        @MainActor func resume() async {
            await recovery.resume(
                eligible: { true },
                permission: { allowed },
                requestToken: { requests += 1 }
            )
        }
        @MainActor func receive() async {
            await recovery.received("device", eligible: { true }, permission: { true }) { _ in
                uploads += 1
                return uploads > 1
            }
        }
        await resume()
        await receive()
        XCTAssertEqual(requests, 0)
        XCTAssertEqual(uploads, 0)

        allowed = true
        await resume()
        await receive() // Temporary server failure.
        await resume()
        await receive()
        XCTAssertEqual(requests, 2)
        XCTAssertEqual(uploads, 2)
        await recovery.resume(
            eligible: { true },
            permission: { XCTFail("Successful registrations need no permission check"); return true },
            requestToken: { XCTFail("Do not register on every app switch") }
        )
        await receive()
        XCTAssertEqual(uploads, 2)

        // An explicit refresh must work even when Apple returns the same token.
        recovery.retry()
        await resume()
        await receive()
        XCTAssertEqual(requests, 3)
        XCTAssertEqual(uploads, 3)
    }

    @MainActor
    func testRegistrationSurvivesOverlappingCallbacksAndTokenRotation() async {
        let recovery = PushRegistrationRecovery()
        var current = true
        var requests = 0
        var uploads = [String]()
        @MainActor func concurrentResume() async {
            await recovery.resume(
                eligible: { current },
                permission: { XCTFail("Overlapping permission check"); return true },
                requestToken: { XCTFail("Overlapping system request") }
            )
        }
        await recovery.resume(
            eligible: { current },
            permission: { await concurrentResume(); return true },
            requestToken: { requests += 1 }
        )
        XCTAssertEqual(requests, 1)
        await recovery.received("original", eligible: { current }, permission: { true }) { token in
            uploads.append(token)
            if token == "original" {
                await concurrentResume()
                for next in ["original", "rotating", "latest"] {
                    await recovery.received(next, eligible: { current }, permission: { true }) { _ in
                        XCTFail("Overlapping device uploads")
                        return false
                    }
                }
            }
            return true
        }
        XCTAssertEqual(uploads, ["original", "latest"])
        await recovery.received("latest", eligible: { current }, permission: { true }) { _ in
            XCTFail("Repeated upload of the same token")
            return false
        }
        await recovery.received("another", eligible: { current }, permission: { true }) { token in
            uploads.append(token)
            await recovery.received("obsolete", eligible: { current }, permission: { true }) { _ in
                XCTFail("Overlapping device uploads")
                return false
            }
            current = false
            return true
        }
        await concurrentResume()
        XCTAssertEqual(uploads, ["original", "latest", "another"])
    }

    @MainActor
    func testRetryRequestedDuringUploadIsNotLostToAnOlderSuccess() async {
        let recovery = PushRegistrationRecovery()
        var requests = 0
        await recovery.resume(eligible: { true }, permission: { true }, requestToken: { requests += 1 })
        await recovery.received("device", eligible: { true }, permission: { true }) { _ in
            recovery.retry()
            return true
        }
        await recovery.resume(eligible: { true }, permission: { true }, requestToken: { requests += 1 })
        XCTAssertEqual(requests, 2)
    }

    @MainActor
    func testRegistrationCannotResumeOnAnObsoleteConnection() async {
        let recovery = PushRegistrationRecovery()
        var current = true
        await recovery.resume(
            eligible: { current },
            permission: { current = false; return true },
            requestToken: { XCTFail("The server changed during the settings lookup") }
        )
        await recovery.received("late", eligible: { current }, permission: { true }) { _ in
            XCTFail("A late callback must not write to another server")
            return false
        }
    }

    @MainActor
    func testPendingSystemRequestsCoalesceAndOldCallbacksCannotCrossConnections() async {
        var starts = 0
        let tokens = PushTokenRequests { starts += 1 }
        let first = PushRegistrationRecovery()
        let second = PushRegistrationRecovery()
        @MainActor func complete(failed: Bool) -> Bool {
            tokens.complete(current: second, failed: failed) { owner in
                XCTAssertTrue(owner === second)
                tokens.request(for: owner)
            }
        }
        for _ in 0..<3 {
            await first.resume(
                eligible: { true }, permission: { true }, requestToken: { tokens.request(for: first) }
            )
        }
        // Settings can ask for a refresh while the app is waiting for APNs.
        first.retry(permissionConfirmed: true)
        tokens.request(for: first)
        tokens.request(for: second)
        XCTAssertEqual(starts, 1)
        XCTAssertFalse(complete(failed: false))
        XCTAssertEqual(starts, 2)
        XCTAssertTrue(complete(failed: false))

        second.retry(permissionConfirmed: true)
        await second.received("current", eligible: { true }, permission: { true }) { _ in true }
        tokens.request(for: first)
        XCTAssertFalse(complete(failed: true))
        await second.resume(
            eligible: { true }, permission: { XCTFail("Stale failure erased the new registration"); return true },
            requestToken: { XCTFail("Stale retry") }
        )
        // A failure for the right connection must be recoverable.
        tokens.request(for: second)
        XCTAssertFalse(complete(failed: true))
        await second.resume(
            eligible: { true }, permission: { true }, requestToken: { tokens.request(for: second) }
        )
        XCTAssertEqual(starts, 5)
        XCTAssertTrue(complete(failed: false))
        XCTAssertTrue(complete(failed: false), "Unsolicited token rotation")
    }

    @MainActor
    func testSuccessfulBackgroundCompletionIsRememberedButARefreshWaitsForForeground() async {
        var foreground = true
        var starts = 0
        let recovery = PushRegistrationRecovery()
        @MainActor func resume() async {
            await recovery.resume(
                eligible: { foreground }, permission: { true }, requestToken: { starts += 1 }
            )
        }
        await resume()
        await recovery.received("current", eligible: { foreground }, permission: { true }) { _ in
            foreground = false
            return true
        }
        foreground = true
        await resume()
        XCTAssertEqual(starts, 1)
        foreground = false
        recovery.retry(permissionConfirmed: true)
        await resume()
        XCTAssertEqual(starts, 1)
        foreground = true
        await resume()
        XCTAssertEqual(starts, 2)
    }

    @MainActor
    func testTokenChangesRecheckPermissionButDuplicateCallbacksDoNot() async {
        let recovery = PushRegistrationRecovery()
        recovery.retry(permissionConfirmed: true)
        var authorized = true
        var uploads = [String]()
        @MainActor func receive(_ token: String) async {
            await recovery.received(token, eligible: { true }, permission: { authorized }) { current in
                uploads.append(current)
                if current == "rotated" {
                    await receive("queued")
                    authorized = false
                }
                return true
            }
        }
        await receive("original")
        authorized = false
        await receive("original")
        XCTAssertEqual(recovery.savedToken, "original")
        await receive("new")
        XCTAssertNil(recovery.savedToken)
        authorized = true
        await recovery.resume(eligible: { true }, permission: { authorized }, requestToken: {})
        await receive("rotated")
        XCTAssertNil(recovery.savedToken)
        XCTAssertEqual(uploads, ["original", "rotated"])
    }
}
