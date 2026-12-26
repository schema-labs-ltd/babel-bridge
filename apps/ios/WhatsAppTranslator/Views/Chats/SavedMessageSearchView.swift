import SwiftUI

struct SavedMessageSearchView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.dismiss) private var dismiss
    @FocusState private var typing: Bool
    let model: SavedSearchModel
    let open: (String) -> Void

    var body: some View {
        let contacts = model.contacts
        NavigationStack {
            VStack(spacing: 0) {
                searchBar
                Divider()
                if model.active {
                    results(contacts: contacts)
                }
            }
            .navigationTitle("Search messages")
            .platformInlineNavigationTitle()
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Close") { dismiss() } }
            }
            .navigationDestination(isPresented: Binding(
                get: { model.selected != nil },
                set: { if !$0 { model.back() } }
            )) {
                if let hit = model.selected, model.active {
                    preview(hit, name: contacts[hit.contactId])
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, idealWidth: 570, minHeight: 420, idealHeight: 620)
        #endif
        .modifier(ReadReceiptCover())
        .onAppear {
            model.observeChanges()
            typing = true
        }
        .onChange(of: model.active, initial: true) { _, active in
            if !active { model.close(); dismiss() }
        }
        .onChange(of: session.preferences.hiddenMessageIDs) { model.visibilityChanged() }
        .onChange(of: Set(contacts.keys)) { previous, current in
            if !previous.isSubset(of: current) { model.visibilityChanged() }
        }
        .onDisappear { model.close() }
    }

    private var searchBar: some View {
        HStack(spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass").foregroundStyle(.secondary)
                TextField("Words or phrase", text: Binding(
                    get: { model.query },
                    set: { model.edit($0) }
                ))
                    .textFieldStyle(.plain)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .submitLabel(.search)
                    #endif
                    .focused($typing)
                    .onSubmit { submit() }
                    .accessibilityIdentifier("saved-search-input")
                if !model.query.isEmpty {
                    Button {
                        model.edit("")
                        typing = true
                    } label: { Image(systemName: "xmark.circle.fill") }
                        .buttonStyle(.plain)
                        .foregroundStyle(.secondary)
                        .accessibilityLabel("Clear search")
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: 40)
            .background(.quaternary, in: RoundedRectangle(cornerRadius: 12))
            Button("Search") { submit() }
                .buttonStyle(.borderedProminent)
                .disabled(model.loading || model.query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                .accessibilityIdentifier("saved-search-submit")
        }
        .padding()
    }

    private func submit() {
        guard !model.loading else { return }
        typing = false
        model.submit()
    }

    @ViewBuilder
    private func results(contacts: [String: String]) -> some View {
        if model.changed {
            ContentUnavailableView {
                Label("Messages changed", systemImage: "arrow.clockwise")
            } description: {
                Text("Search again to see current results.")
            } actions: { Button("Search again") { submit() } }
        } else if model.failure == .signInRequired {
            ContentUnavailableView("Sign in again", systemImage: "lock",
                                   description: Text(SavedMessageReader.Failure.signInRequired.searchDescription))
        } else if model.failure == .invalidPhrase {
            ContentUnavailableView("Try a shorter phrase", systemImage: "text.magnifyingglass",
                                   description: Text("Enter 1 to 120 characters. Some emoji use more than one."))
        } else if model.phrase.isEmpty {
            ContentUnavailableView("Find a message in any chat", systemImage: "text.magnifyingglass",
                                   description: Text("Search saved text, translations and captions. Preview a result without marking messages as read."))
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("saved-search-introduction")
        } else {
            List {
                ForEach(model.matches, id: \.messageId) { hit in
                    if let name = contacts[hit.contactId], !session.preferences.hiddenMessageIDs.contains(hit.messageId) {
                        Button {
                            typing = false
                            model.preview(hit)
                        } label: {
                            SavedMatchRow(name: name, hit: hit, phrase: model.phrase)
                        }
                        .buttonStyle(.plain)
                        .disabled(model.loading)
                        .accessibilityIdentifier("saved-search-hit")
                    }
                }
                if model.loading {
                    loading("Searching saved messages…")
                } else if let failure = model.failure {
                    problem(failure)
                } else {
                    if model.matches.isEmpty {
                        Text(model.cursor == nil ? "No messages found." : "No matches yet. Older messages are available.")
                            .foregroundStyle(.secondary)
                    }
                    if model.cursor != nil {
                        Button("Search older messages") { model.older() }
                    }
                }
            }
            .listStyle(.plain)
            .platformDismissesKeyboard()
        }
    }

    private func preview(_ hit: SavedSearchModel.Match, name: String?) -> some View {
        Group {
            if model.loading {
                loading("Loading nearby messages…")
            } else if let failure = model.failure {
                problem(failure)
            } else if let window = model.window, let name, model.mayOpen(hit) {
                SavedContextView(window: window, hit: hit, name: name, phrase: model.phrase)
            }
        }
        .navigationTitle(name ?? "Message preview")
        .platformInlineNavigationTitle()
        .toolbar {
            if model.mayOpen(hit) {
                ToolbarItem(placement: .primaryAction) {
                    Button("Open chat") {
                        guard model.mayOpen(hit) else { return }
                        dismiss()
                        open(hit.contactId)
                    }
                    .accessibilityIdentifier("saved-search-open-chat")
                }
            }
        }
    }

    private func loading(_ title: String) -> some View {
        HStack(spacing: 12) {
            ProgressView()
            Text(title)
            Spacer()
            Button("Cancel") {
                if model.selected != nil { model.back() }
                else if model.cursor != nil { model.stop() }
                else { model.edit(model.query) }
            }
            .buttonStyle(.borderless)
        }
        .padding()
    }

    private func problem(_ failure: SavedMessageReader.Failure) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(failure.searchDescription)
            if failure != .serverUpdateRequired {
                Button("Try again") { model.retry() }.buttonStyle(.bordered)
            }
        }
        .padding()
    }
}

private extension SavedMessageReader.Failure {
    var searchDescription: String {
        switch self {
        case .invalidPhrase: "Enter a phrase of up to 120 characters."
        case .unavailable: "Couldn’t load saved messages. Check your connection and try again."
        case .signInRequired: "Reconnect to your server before searching again."
        case .serverUpdateRequired: "Update your server to search saved messages."
        case .messageChanged: "This message is no longer available."
        case .invalidResponse: "Couldn’t verify the messages returned by the server."
        }
    }
}
