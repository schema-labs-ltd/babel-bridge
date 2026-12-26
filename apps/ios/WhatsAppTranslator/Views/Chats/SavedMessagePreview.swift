import SwiftUI

extension SavedMessageResults.Match.Source {
    var title: String {
        switch self {
        case .original: "Original"
        case .translation: "Translation"
        case .caption: "Caption"
        case .translatedCaption: "Translated caption"
        }
    }

    var translated: Bool { self == .translation || self == .translatedCaption }
}

enum SavedHighlight {
    // Plain attributed text keeps markup and URLs in private messages inert.
    static func text(_ value: String, matching phrase: String) -> AttributedString {
        var rendered = AttributedString(value)
        if !phrase.isEmpty, let range = rendered.range(of: phrase, options: [.caseInsensitive, .literal]) {
            rendered[range].backgroundColor = .yellow
            rendered[range].foregroundColor = .black
        }
        return rendered
    }
}

struct SavedMatchRow: View {
    let name: String
    let hit: SavedMessageResults.Match
    let phrase: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            ViewThatFits(in: .horizontal) {
                HStack { heading; Spacer(); time }
                VStack(alignment: .leading, spacing: 4) { heading; time }
            }
            Text(SavedHighlight.text(hit.excerpt, matching: phrase))
                .fixedSize(horizontal: false, vertical: true)
            Label(hit.source.title, systemImage: hit.source.translated ? "globe" : "text.alignleft")
                .font(.caption)
                .foregroundStyle(.secondary)
        }
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var heading: some View {
        Text(verbatim: name).font(.headline)
    }

    private var time: some View {
        Text(Date(timeIntervalSince1970: TimeInterval(hit.timestamp) / 1_000), format: .dateTime.day().month().year().hour().minute())
            .font(.caption)
            .foregroundStyle(.secondary)
    }
}

/// A static excerpt and its neighbours. No media, link, translation or read-receipt views.
struct SavedContextView: View {
    @Environment(\.translatorPalette) private var palette
    @Environment(AppSession.self) private var session
    let window: SavedMessageContext
    let hit: SavedMessageResults.Match
    let name: String
    let phrase: String

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if window.earlierIncomplete { note("Some earlier messages aren’t shown.") }
                    ForEach(window.messages, id: \.messageId) { row in
                        if !session.preferences.hiddenMessageIDs.contains(row.messageId) {
                            bubble(row, selected: row.messageId == hit.messageId)
                        }
                    }
                    if window.laterIncomplete { note("Some later messages aren’t shown.") }
                }
                .padding()
            }
            .onAppear { proxy.scrollTo("matched-field", anchor: .center) }
        }
    }

    private func note(_ text: String) -> some View {
        Text(verbatim: text).font(.caption).foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
    }

    private func bubble(_ row: SavedMessageContext.Line, selected: Bool) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            if selected {
                Label("Match in \(hit.source.title.lowercased())", systemImage: "text.magnifyingglass")
                    .font(.caption.bold())
                    .foregroundStyle(palette.deepAccent)
                    .accessibilityIdentifier("saved-search-match")
            }
            HStack(alignment: .firstTextBaseline) {
                Text(verbatim: row.isFromMe ? "You" : (row.senderName ?? name)).font(.subheadline.bold())
                Spacer()
                Text(Date(timeIntervalSince1970: TimeInterval(row.timestamp) / 1_000), format: .dateTime.day().month().year().hour().minute())
                    .font(.caption).foregroundStyle(.secondary)
            }
            if let original = row.originalText {
                field(original, anchor: selected && (!hit.source.translated || row.translatedText == nil))
            }
            if let translation = row.translatedText {
                if row.originalText != nil { Divider() }
                Text("Translation").font(.caption).foregroundStyle(.secondary)
                field(translation, anchor: selected && (hit.source.translated || row.originalText == nil))
            }
            if row.originalText == nil && row.translatedText == nil {
                Text(verbatim: row.kind.capitalized).italic().foregroundStyle(.secondary)
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(selected ? palette.accent.opacity(0.13) : Color.secondary.opacity(0.08),
                    in: RoundedRectangle(cornerRadius: 12))
    }

    @ViewBuilder
    private func field(_ value: String, anchor: Bool) -> some View {
        if anchor {
            Text(SavedHighlight.text(value, matching: phrase)).fixedSize(horizontal: false, vertical: true)
                .id("matched-field")
        } else {
            Text(verbatim: value).fixedSize(horizontal: false, vertical: true)
        }
    }
}
