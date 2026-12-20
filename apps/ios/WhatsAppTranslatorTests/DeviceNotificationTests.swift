import XCTest
import UserNotifications
@testable import WhatsAppTranslator

final class DeviceNotificationTests: XCTestCase {
    @MainActor
    func testDeviceNotificationRequiresPermissionAndRegistration() async {
        let tester = DeviceNotificationTester()
        let device = PushDeviceRegistration(installationId: "sample", token: "fixture", environment: "sandbox")
        var refreshes = 0
        var sends = 0
        for status in [UNAuthorizationStatus.denied, .notDetermined] {
            let result = await tester.run(
                prepare: { (status, device) }, refresh: { refreshes += 1 },
                send: { _ in sends += 1; return true }
            )
            XCTAssertEqual(result, .permission)
        }
        XCTAssertEqual(refreshes, 0)
        let waiting = await tester.run(
            prepare: { (.authorized, nil) }, refresh: { refreshes += 1 },
            send: { _ in sends += 1; return true }
        )
        XCTAssertEqual(waiting, .registering)
        XCTAssertEqual(refreshes, 1)
        XCTAssertEqual(sends, 0)
    }

    @MainActor
    func testDeviceNotificationSendsOnceAndOnlyReportsConfirmedAcceptance() async {
        let tester = DeviceNotificationTester()
        let device = PushDeviceRegistration(installationId: "sample", token: "fixture", environment: "sandbox")
        var sends = 0
        var refreshes = 0
        let cases: [(Result<Bool, APIError>, DeviceNotificationTest)] = [
            (.success(true), .accepted),
            (.success(false), .unavailable),
            (.failure(.server("push_disabled")), .disabled),
            (.failure(.server("push_not_registered")), .registering),
            (.failure(.server("push_device_rejected")), .rejected),
            (.failure(.server("push_provider_failed")), .providerFailed),
            (.failure(.server("Old server returned private details")), .unavailable),
            (.failure(.decoding("Unknown response")), .unavailable),
        ]
        for (response, expected) in cases {
            let before = sends
            let result = await tester.run(
                prepare: { (.authorized, device) }, refresh: { refreshes += 1 }
            ) { registration in
                sends += 1
                XCTAssertEqual(registration.installationId, device.installationId)
                XCTAssertEqual(registration.environment, device.environment)
                XCTAssertEqual(registration.token, device.token)
                return try response.get()
            }
            XCTAssertEqual(sends, before + 1)
            XCTAssertEqual(result, expected)
            XCTAssertFalse(result.message.contains("private details"))
        }
        XCTAssertEqual(refreshes, 2)
    }

    @MainActor
    func testRepeatedTapAndOldServerDoNotSendAnotherRequest() async throws {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [DeviceTestProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let api = APIClient(session: session)
        await api.configure(try ServerConfiguration.make(address: "https://device-test.invalid", password: "fixture"))
        let tester = DeviceNotificationTester()
        let device = PushDeviceRegistration(installationId: "sample", token: "fixture", environment: "sandbox")
        DeviceTestProtocol.log.reset()

        @MainActor
        func tapAgain() async {
            let concurrent = await tester.run(
                prepare: { XCTFail("Started a second settings lookup"); return (.authorized, device) },
                refresh: { XCTFail() },
                send: { try await api.testPushOnDevice($0) }
            )
            XCTAssertNotEqual(concurrent, .accepted)
        }

        let result = await tester.run(
            prepare: {
                // Settings can be reopened before the permission lookup finishes.
                await tapAgain()
                return (.authorized, device)
            },
            refresh: { XCTFail() }
        ) { registration in
            await tapAgain()
            return try await api.testPushOnDevice(registration)
        }
        XCTAssertEqual(result, .unavailable)
        XCTAssertEqual(DeviceTestProtocol.log.requests, ["POST /api/push/test-device"])
    }
}

private final class DeviceTestProtocol: URLProtocol, @unchecked Sendable {
    final class Log: @unchecked Sendable {
        private let lock = NSLock()
        private var entries: [String] = []
        var requests: [String] { lock.withLock { entries } }
        func reset() { lock.withLock { entries = [] } }
        func record(_ entry: String) { lock.withLock { entries.append(entry) } }
    }

    static let log = Log()
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        let url = request.url!
        Self.log.record("\(request.httpMethod ?? "") \(url.path)")
        let response = HTTPURLResponse(url: url, statusCode: 404, httpVersion: nil, headerFields: nil)!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data("No such route".utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}
