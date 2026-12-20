import AppKit
import SwiftUI

@main
struct BabelBridgeMacApp: App {
    @NSApplicationDelegateAdaptor(MacNotificationAppDelegate.self) private var notificationAppDelegate
    @Environment(\.scenePhase) private var scenePhase
    @State private var session = AppSession()

    var body: some Scene {
        WindowGroup("Babel Bridge") {
            RootView()
                .environment(session)
                .environment(\.translatorPalette, TranslatorPalette.make(session.preferences.theme))
                .tint(TranslatorPalette.make(session.preferences.theme).accent)
                .preferredColorScheme(session.preferences.colorMode.colorScheme)
                .frame(
                    minWidth: MacChatLayoutMetrics.minimumWindowWidth,
                    minHeight: MacChatLayoutMetrics.minimumWindowHeight
                )
                .task {
                    // WhatsApp shows the account online only while the app is frontmost, as with
                    // WhatsApp Desktop, so the phone keeps its notifications otherwise.
                    await session.observeAppActivation(
                        isActive: NSApplication.shared.isActive,
                        didBecomeActive: NSApplication.didBecomeActiveNotification,
                        didResignActive: NSApplication.didResignActiveNotification
                    )
                    await session.appIcons.restoreDockIcon()
                    await session.start()
                }
                .onChange(of: scenePhase) { _, phase in
                    guard phase == .active else { return }
                    Task { await session.becameActive() }
                }
        }
        .defaultSize(
            width: MacChatLayoutMetrics.defaultWindowWidth,
            height: MacChatLayoutMetrics.defaultWindowHeight
        )
        .windowToolbarStyle(.unifiedCompact)
        .commands {
            SidebarCommands()
            CommandGroup(after: .toolbar) {
                Button("Refresh") {
                    Task {
                        if session.mainTab == .messages { await session.loadFeed() }
                        else { await session.refresh(reportTransientFailures: true) }
                    }
                }
                .keyboardShortcut("r", modifiers: .command)
            }
            CommandGroup(replacing: .help) {
                Link("What’s new", destination: ProjectLinks.whatsNew)
                Divider()
                Link("Babel Bridge on GitHub", destination: ProjectLinks.repository)
                Link("Report an Issue", destination: ProjectLinks.issues)
            }
        }

        Settings {
            MacSettingsView()
                .environment(session)
                .environment(\.translatorPalette, TranslatorPalette.make(session.preferences.theme))
                .tint(TranslatorPalette.make(session.preferences.theme).accent)
                .preferredColorScheme(session.preferences.colorMode.colorScheme)
        }
        .windowResizability(.contentSize)
    }

}
