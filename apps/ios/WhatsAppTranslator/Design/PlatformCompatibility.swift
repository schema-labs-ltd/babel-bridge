import CoreGraphics
import SwiftUI

#if canImport(UIKit)
import UIKit

typealias PlatformImage = UIImage
#elseif canImport(AppKit)
import AppKit

typealias PlatformImage = NSImage
#endif

extension Image {
    init(platformImage: PlatformImage) {
        #if canImport(UIKit)
        self.init(uiImage: platformImage)
        #elseif canImport(AppKit)
        self.init(nsImage: platformImage)
        #endif
    }
}

extension PlatformImage {
    func platformJPEGData(compressionQuality: CGFloat) -> Data? {
        #if canImport(UIKit)
        jpegData(compressionQuality: compressionQuality)
        #elseif canImport(AppKit)
        guard let tiffRepresentation,
              let representation = NSBitmapImageRep(data: tiffRepresentation) else { return nil }
        return representation.representation(
            using: .jpeg,
            properties: [.compressionFactor: compressionQuality]
        )
        #endif
    }

    func platformResizedForUpload(scale: CGFloat) -> PlatformImage? {
        guard scale > 0, scale < 1 else { return self }
        let targetSize = CGSize(
            width: max(1, size.width * scale),
            height: max(1, size.height * scale)
        )

        #if canImport(UIKit)
        let format = UIGraphicsImageRendererFormat.default()
        format.scale = 1
        format.opaque = true
        return UIGraphicsImageRenderer(size: targetSize, format: format).image { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin: .zero, size: targetSize))
            draw(in: CGRect(origin: .zero, size: targetSize))
        }
        #elseif canImport(AppKit)
        let resized = NSImage(size: targetSize)
        resized.lockFocus()
        NSColor.white.setFill()
        NSRect(origin: .zero, size: targetSize).fill()
        draw(
            in: NSRect(origin: .zero, size: targetSize),
            from: NSRect(origin: .zero, size: size),
            operation: .copy,
            fraction: 1
        )
        resized.unlockFocus()
        return resized
        #endif
    }
}

enum PhotoUploadPreparer {
    private static let megabyte = 1_024 * 1_024
    private static let singlePhotoMaximumBytes = 15 * megabyte
    private static let albumMaximumBytes = 60 * megabyte
    private static let passthroughMimeTypes = Set(["image/jpeg", "image/png", "image/gif", "image/webp"])
    private static let jpegQualities: [CGFloat] = [0.88, 0.72, 0.56, 0.4, 0.28]

    static func maximumBytes(forPhotoCount count: Int) -> Int {
        let safeCount = max(1, count)
        return min(singlePhotoMaximumBytes, albumMaximumBytes / safeCount)
    }

    static func prepare(
        data: Data,
        mimeType: String,
        image: PlatformImage,
        maximumBytes: Int
    ) -> OutgoingImage? {
        guard !data.isEmpty, maximumBytes > 0 else { return nil }
        if passthroughMimeTypes.contains(mimeType), data.count <= maximumBytes {
            return OutgoingImage(data: data, mimeType: mimeType)
        }

        var candidate = image
        for _ in 0..<6 {
            var smallestData: Data?
            for quality in jpegQualities {
                guard let encoded = candidate.platformJPEGData(compressionQuality: quality) else { continue }
                smallestData = encoded
                if encoded.count <= maximumBytes {
                    return OutgoingImage(data: encoded, mimeType: "image/jpeg")
                }
            }

            guard let smallestData else { return nil }
            let estimatedScale = sqrt(CGFloat(maximumBytes) / CGFloat(smallestData.count)) * 0.9
            let scale = min(0.82, max(0.35, estimatedScale))
            guard let resized = candidate.platformResizedForUpload(scale: scale) else { return nil }
            candidate = resized
        }
        return nil
    }
}

enum DemoImageFactory {
    static func landscape(size: CGSize) -> PlatformImage {
        let width = Int(size.width)
        let height = Int(size.height)
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        guard let context = CGContext(
            data: nil,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: colorSpace,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else {
            return emptyImage(size: size)
        }

        context.setFillColor(CGColor(red: 0.57, green: 0.83, blue: 0.93, alpha: 1))
        context.fill(CGRect(origin: .zero, size: size))
        context.setFillColor(CGColor(red: 1, green: 0.84, blue: 0.38, alpha: 1))
        context.fillEllipse(in: CGRect(
            x: size.width * 0.75,
            y: size.height * 0.67,
            width: size.width * 0.134,
            height: size.width * 0.134
        ))

        let hills = CGMutablePath()
        hills.move(to: CGPoint(x: 0, y: size.height * 0.21))
        hills.addCurve(
            to: CGPoint(x: size.width, y: size.height * 0.35),
            control1: CGPoint(x: size.width * 0.23, y: size.height * 0.48),
            control2: CGPoint(x: size.width * 0.66, y: size.height * 0.07)
        )
        hills.addLine(to: CGPoint(x: size.width, y: 0))
        hills.addLine(to: .zero)
        hills.closeSubpath()
        context.addPath(hills)
        context.setFillColor(CGColor(red: 0.24, green: 0.57, blue: 0.36, alpha: 1))
        context.fillPath()
        context.setFillColor(CGColor(red: 0.13, green: 0.42, blue: 0.28, alpha: 1))
        context.fill(CGRect(x: 0, y: 0, width: size.width, height: size.height * 0.17))

        guard let cgImage = context.makeImage() else { return emptyImage(size: size) }
        #if canImport(UIKit)
        return UIImage(cgImage: cgImage)
        #elseif canImport(AppKit)
        return NSImage(cgImage: cgImage, size: size)
        #endif
    }

    private static func emptyImage(size: CGSize) -> PlatformImage {
        #if canImport(UIKit)
        return UIImage()
        #elseif canImport(AppKit)
        return NSImage(size: size)
        #endif
    }
}

extension View {
    @ViewBuilder
    func platformInlineNavigationTitle() -> some View {
        #if os(iOS)
        navigationBarTitleDisplayMode(.inline)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformDismissesKeyboard() -> some View {
        #if os(iOS)
        scrollDismissesKeyboard(.interactively)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformSwipeDownDismissesKeyboard() -> some View {
        #if os(iOS)
        simultaneousGesture(
            DragGesture(minimumDistance: 30).onEnded { gesture in
                // Short timelines may not scroll far enough for interactive dismissal.
                guard gesture.translation.height > 60,
                      gesture.translation.height > abs(gesture.translation.width) * 1.5 else { return }
                UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            }
        )
        #else
        self
        #endif
    }

    /// Chat bars fade into the wallpaper. iOS 26 blurs scrolled content softly under a clear bar, so
    /// forcing a material there would draw a solid band over the wallpaper instead of that fade.
    @ViewBuilder
    func platformChatNavigationBackground() -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            self
        } else {
            toolbarBackground(.ultraThinMaterial, for: .navigationBar)
                .toolbarBackground(.visible, for: .navigationBar)
        }
        #else
        self
        #endif
    }

    /// Places custom content as a bar in the top safe area. On iOS 26 the bar receives the system's
    /// soft scroll-edge effect, so messages scrolling beneath it blur and fade as they do under a
    /// WhatsApp chat header; elsewhere it is an ordinary safe-area inset.
    @ViewBuilder
    func platformTopSafeAreaBar<Bar: View>(@ViewBuilder content: () -> Bar) -> some View {
        #if os(iOS)
        if #available(iOS 26.0, *) {
            safeAreaBar(edge: .top, spacing: 0, content: content)
        } else {
            safeAreaInset(edge: .top, spacing: 0, content: content)
        }
        #else
        safeAreaInset(edge: .top, spacing: 0, content: content)
        #endif
    }

    @ViewBuilder
    func platformInteractiveDismissDisabled(_ disabled: Bool) -> some View {
        #if os(iOS)
        interactiveDismissDisabled(disabled)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformUncapitalizedInput() -> some View {
        #if os(iOS)
        textInputAutocapitalization(.never)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformWordsInput() -> some View {
        #if os(iOS)
        textInputAutocapitalization(.words)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformURLInput() -> some View {
        #if os(iOS)
        textInputAutocapitalization(.never)
            .keyboardType(.URL)
            .textContentType(.URL)
            .submitLabel(.next)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformPasswordInput() -> some View {
        #if os(iOS)
        textContentType(.password)
            .submitLabel(.go)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformCompactControlTypography() -> some View {
        #if os(iOS)
        dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformSheetSize(minWidth: CGFloat, minHeight: CGFloat) -> some View {
        #if os(macOS)
        frame(width: minWidth, height: minHeight)
        #else
        self
        #endif
    }

    @ViewBuilder
    func platformGroupedFormStyle() -> some View {
        #if os(macOS)
        formStyle(.grouped)
        #else
        self
        #endif
    }
}

enum NativeLayoutPolicy {
    static func usesStackedChatRow(for dynamicTypeSize: DynamicTypeSize) -> Bool {
        dynamicTypeSize.isAccessibilitySize
    }

    static func usesCompactMessageChrome(for dynamicTypeSize: DynamicTypeSize) -> Bool {
        dynamicTypeSize.isAccessibilitySize
    }
}

extension Color {
    static var platformPrimaryLabel: Color {
        #if canImport(UIKit)
        Color(uiColor: .label)
        #else
        Color(nsColor: .labelColor)
        #endif
    }

    static var platformSecondaryLabel: Color {
        #if canImport(UIKit)
        Color(uiColor: .secondaryLabel)
        #else
        Color(nsColor: .secondaryLabelColor)
        #endif
    }
}

var platformTrailingToolbarPlacement: ToolbarItemPlacement {
    #if os(macOS)
    .primaryAction
    #else
    .topBarTrailing
    #endif
}

#if os(macOS)
enum MacChatLayoutMetrics {
    static let minimumWindowWidth: CGFloat = 980
    static let minimumWindowHeight: CGFloat = 620
    static let defaultWindowWidth: CGFloat = 1_260
    static let defaultWindowHeight: CGFloat = 800
    static let minimumSidebarWidth: CGFloat = 300
    static let idealSidebarWidth: CGFloat = 330
    static let maximumSidebarWidth: CGFloat = 380
    static let maximumBubbleWidth: CGFloat = 620
    static let timelineHorizontalPadding: CGFloat = 32
    static let settingsSheetMinimumWidth: CGFloat = 560
    static let settingsSheetMinimumHeight: CGFloat = 500
    static let costSheetMinimumWidth: CGFloat = 420
    static let costSheetMinimumHeight: CGFloat = 320
    static let mediaSheetMinimumWidth: CGFloat = 560
    static let mediaSheetMinimumHeight: CGFloat = 520
}
#endif

#if os(iOS)
/// The safe-area inset varies with the title and filter layout. Only travel
/// beyond the resting top edge counts towards a pull.
enum ChatRefreshPull: Equatable {
    case resting, pulling, ready

    init(offset: CGFloat, topInset: CGFloat) {
        let distance = -(offset + topInset)
        self = distance >= 64 ? .ready : distance > 20 ? .pulling : .resting
    }

    func released(from previous: ScrollPhase, to next: ScrollPhase) -> Bool {
        self == .ready && previous == .interacting && (next == .decelerating || next == .idle)
    }
}

/// Keep the system list for swipe actions, selection and scrolling. Observe the
/// drag instead of installing a second gesture or changing the navigation inset.
@available(iOS 26.0, *)
struct CompactChatRefresh: ViewModifier {
    @Environment(AppSession.self) private var session
    @State private var pull: ChatRefreshPull = .resting
    @State private var requested = false

    func body(content: Content) -> some View {
        content
            .scrollBounceBehavior(.always, axes: .vertical)
            .onScrollGeometryChange(for: ChatRefreshPull.self) { geometry in
                ChatRefreshPull(offset: geometry.contentOffset.y, topInset: geometry.contentInsets.top)
            } action: { _, stage in
                pull = stage
            }
            .onScrollPhaseChange { previous, next, context in
                let geometry = context.geometry
                let stage = ChatRefreshPull(offset: geometry.contentOffset.y, topInset: geometry.contentInsets.top)
                if stage.released(from: previous, to: next) { requestRefresh() }
            }
            .accessibilityAction(named: "Refresh chats") { requestRefresh() }
            .task(id: requested) {
                guard requested else { return }
                defer { requested = false }
                await session.refresh(reportTransientFailures: true)
            }
            .overlay(alignment: .top) {
                if requested || pull != .resting {
                    Group {
                        if requested {
                            ProgressView().accessibilityLabel("Refreshing chats")
                        } else {
                            Image(systemName: pull == .ready ? "arrow.up" : "arrow.down")
                                .accessibilityLabel(pull == .ready ? "Release to refresh" : "Pull to refresh")
                        }
                    }
                    .frame(width: 36, height: 36)
                    .background(.regularMaterial, in: Circle())
                    .allowsHitTesting(false)
                }
            }
    }

    private func requestRefresh() {
        guard !requested, !session.isRefreshing else { return }
        requested = true
    }
}
#endif
