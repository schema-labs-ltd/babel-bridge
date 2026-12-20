import AuthenticationServices
import Network
import SwiftUI
#if os(iOS)
import UIKit

private struct DeviceNotificationTestRow: View {
    @Environment(AppSession.self) private var session
    @Environment(\.openURL) private var openURL
    @State private var checking = false
    @State private var result: DeviceNotificationTest?

    var body: some View {
        Button {
            guard !checking else { return }
            checking = true
            result = nil
            Task {
                result = await PushNotificationCoordinator.shared.testNotifications(for: session)
                checking = false
            }
        } label: {
            if checking {
                ProgressView("Testing notifications…")
            } else {
                Label("Test notifications on this device", systemImage: "bell.badge")
            }
        }
        .accessibilityIdentifier("test-device-notifications")
        .disabled(checking)
        if let result {
            Text(result.message)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .accessibilityIdentifier("device-notification-result")
            if result == .permission, let url = URL(string: UIApplication.openNotificationSettingsURLString) {
                Button("Open notification settings") { openURL(url) }
            }
        }
    }
}
#endif

// Public Help destinations never depend on the connected server or account.
enum ProjectLinks {
    static let whatsNew = URL(string: "https://schema-labs-ltd.github.io/babel-bridge/whats-new.html")!
    static let repository = URL(string: "https://github.com/schema-labs-ltd/babel-bridge")!
    static let issues = repository.appending(path: "issues")
}

struct WhatsNewLink: View {
    var body: some View {
        Link(destination: ProjectLinks.whatsNew) {
            Label("What’s new", systemImage: "arrow.up.right.square")
        }
        .accessibilityIdentifier("whats-new-link")
    }
}

struct AppSettingsView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var settings = OpenAISettings(model: nil, reasoningEffort: nil, available: nil)
    @State private var isLoading = true
    @State private var isSaving = false
    @State private var error: String?

    private let models = [
        ("", "App defaults"),
        ("gpt-6-astra", "GPT-6 Astra"),
        ("gpt-5.6-sol", "GPT-5.6 Sol · most capable"),
        ("gpt-5.6-terra", "GPT-5.6 Terra · balanced"),
        ("gpt-5.6-luna", "GPT-5.6 Luna · fastest value"),
    ]
    private let efforts = [
        ("", "Task default"), ("none", "None"), ("low", "Low"),
        ("medium", "Medium"), ("high", "High"), ("xhigh", "Extra high"), ("max", "Maximum"),
    ]

    var body: some View {
        NavigationStack {
            Form {
                Section("Notifications") {
                    MessageToneSettingsRow()
                    #if os(iOS)
                    if !session.demoMode { DeviceNotificationTestRow() }
                    #endif
                }
                Section {
                    WhatsNewLink()
                }

                VoicePreferenceSection(scope: "outgoing")

                Section("Connection") {
                    LabeledContent("Server", value: session.configuration?.baseURL.host() ?? "Not configured")
                    LabeledContent("WhatsApp", value: session.backendStatus.connected ? "Connected" : "Disconnected")
                }

                Section {
                    if isLoading {
                        HStack { Spacer(); ProgressView("Loading GPT settings…"); Spacer() }
                    }
                    Picker("GPT model", selection: modelBinding) {
                        ForEach(models, id: \.0) { Text($0.1).tag($0.0) }
                    }
                    .platformCompactControlTypography()
                    .disabled(isLoading || isSaving)
                    Picker("Reasoning", selection: effortBinding) {
                        ForEach(efforts, id: \.0) { Text($0.1).tag($0.0) }
                    }
                    .platformCompactControlTypography()
                    .disabled(isLoading || isSaving)
                } header: {
                    Text("OpenAI")
                } footer: {
                    Text("App defaults preserve the backend’s task-specific model and reasoning choices.")
                }

                Section {
                    ChatGPTAccountRows()
                } header: {
                    Text("ChatGPT account")
                } footer: {
                    Text("Signing in uses your ChatGPT plan for translation, AI replies and topics instead of the server’s API key.")
                }

                Section {
                    NavigationLink {
                        AppIconPickerView()
                    } label: {
                        LabeledContent("App icon", value: session.appIcons.selected.title)
                    }
                    .accessibilityIdentifier("app-icon-settings")
                    Picker("Theme", selection: themeBinding) {
                        ForEach(AppTheme.allCases) { theme in Text(theme.title).tag(theme) }
                    }
                    .platformCompactControlTypography()
                    Picker("Appearance", selection: colorModeBinding) {
                        ForEach(AppColorMode.allCases) { mode in Text(mode.title).tag(mode) }
                    }
                    .platformCompactControlTypography()
                    NavigationLink {
                        WallpaperPickerView()
                    } label: {
                        LabeledContent("Chat wallpaper", value: session.preferences.wallpaper.title)
                    }
                    ThemePreview(theme: session.preferences.theme)
                } header: {
                    Text("Appearance")
                } footer: {
                    Text("Themes change the native chat palette. Appearance can follow the system or stay light or dark.")
                }

                Section {
                    Button("Change server", role: .destructive) {
                        dismiss()
                        session.forgetServer()
                    }
                } footer: {
                    Text("This forgets the address and password on this device. It does not log WhatsApp out or delete backend data.")
                }
            }
            .navigationTitle("Settings")
            .platformInlineNavigationTitle()
            .toolbar {
                #if os(macOS)
                ToolbarItem(placement: .primaryAction) {
                    Button("Save GPT") { save() }
                        .fontWeight(.semibold)
                        .disabled(isLoading || isSaving)
                }
                #else
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save GPT") { save() }
                        .fontWeight(.semibold)
                        .disabled(isLoading || isSaving)
                }
                #endif
            }
            .task { await load() }
            .alert("Couldn’t save settings", isPresented: errorPresented) {
                Button("OK") { error = nil }
            } message: { Text(error ?? "Please try again.") }
        }
        #if os(macOS)
        .platformSheetSize(
            minWidth: MacChatLayoutMetrics.settingsSheetMinimumWidth,
            minHeight: MacChatLayoutMetrics.settingsSheetMinimumHeight
        )
        #endif
    }

    private var modelBinding: Binding<String> {
        Binding(get: { settings.model ?? "" }, set: { settings.model = $0.isEmpty ? nil : $0 })
    }

    private var effortBinding: Binding<String> {
        Binding(get: { settings.reasoningEffort ?? "" }, set: { settings.reasoningEffort = $0.isEmpty ? nil : $0 })
    }

    private var themeBinding: Binding<AppTheme> {
        Binding(get: { session.preferences.theme }, set: { session.preferences.theme = $0 })
    }

    private var colorModeBinding: Binding<AppColorMode> {
        Binding(get: { session.preferences.colorMode }, set: { session.preferences.colorMode = $0 })
    }

    private var errorPresented: Binding<Bool> {
        Binding(get: { error != nil }, set: { if !$0 { error = nil } })
    }

    private func load() async {
        do { settings = try await session.openAISettings() }
        catch { self.error = error.localizedDescription }
        isLoading = false
    }

    private func save() {
        isSaving = true
        Task {
            do {
                try await session.saveOpenAISettings(settings)
                dismiss()
            } catch {
                self.error = error.localizedDescription
                isSaving = false
            }
        }
    }
}

private struct ThemePreview: View {
    let theme: AppTheme

    var body: some View {
        let palette = TranslatorPalette.make(theme)
        VStack(spacing: 8) {
            HStack {
                Text("Incoming message")
                    .padding(9)
                    .background(palette.incomingBubble, in: RoundedRectangle(cornerRadius: 12))
                Spacer()
            }
            HStack {
                Spacer()
                Text("Translated reply")
                    .padding(9)
                    .background(palette.outgoingBubble, in: RoundedRectangle(cornerRadius: 12))
            }
        }
        .font(.caption)
        .padding(12)
        .background(palette.chatBackground, in: RoundedRectangle(cornerRadius: 14))
        .platformCompactControlTypography()
        .animation(.snappy, value: theme)
    }
}

private struct WallpaperPickerView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.colorScheme) private var colorScheme
    @State private var previewDark = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Picker("Preview appearance", selection: $previewDark) {
                    Text("Light").tag(false)
                    Text("Dark").tag(true)
                }
                .pickerStyle(.segmented)
                Text("Choose a background for all chats. Each design automatically adapts to your appearance.")
                    .font(.subheadline).foregroundStyle(.secondary)
                LazyVGrid(columns: [GridItem(.adaptive(minimum: 145), spacing: 14)], spacing: 14) {
                    ForEach(AppWallpaper.allCases) { wallpaper in
                        Button {
                            session.preferences.wallpaper = wallpaper
                        } label: {
                            VStack(alignment: .leading, spacing: 0) {
                                TranslatorPalette.make(session.preferences.theme).chatBackground
                                    .overlay { WallpaperPattern(wallpaper: wallpaper, tileSize: 180) }
                                    .environment(\.colorScheme, previewDark ? .dark : .light)
                                    .frame(height: 156)
                                HStack {
                                    Text(wallpaper.title).font(.subheadline.weight(.medium))
                                    Spacer(minLength: 4)
                                    Image(systemName: session.preferences.wallpaper == wallpaper ? "checkmark.circle.fill" : "circle")
                                        .foregroundStyle(session.preferences.wallpaper == wallpaper ? Color.accentColor : Color.secondary)
                                }
                                .padding(12)
                            }
                            .background(.background)
                            .clipShape(RoundedRectangle(cornerRadius: 16))
                            .overlay {
                                RoundedRectangle(cornerRadius: 16)
                                    .stroke(session.preferences.wallpaper == wallpaper ? Color.accentColor : Color.secondary.opacity(0.2), lineWidth: session.preferences.wallpaper == wallpaper ? 2 : 1)
                            }
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(wallpaper.title)
                        .accessibilityAddTraits(session.preferences.wallpaper == wallpaper ? .isSelected : [])
                    }
                }
            }
            .padding(20)
        }
        .navigationTitle("Chat wallpaper")
        .platformInlineNavigationTitle()
        .onAppear { previewDark = colorScheme == .dark }
    }
}

