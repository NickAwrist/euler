import EulerAPI
import SwiftUI

/// The app's frame: a new chat or an open chat, with the chat list in a drawer
/// that slides in from the leading edge, as the web's sidebar does.
struct HomeView: View {
    @Environment(AppSession.self) private var session
    @Environment(\.palette) private var palette
    @State private var screen = Screen.newChat(UUID(), ephemeral: false)
    @State private var drawerOpen = false
    /// The drawer's travel while a finger drags it, in points from where it rests.
    @State private var drag: CGFloat = 0
    /// Whether the drawer is still sliding shut, which keeps it on screen until it has.
    @State private var closing = false
    /// The screen's opacity while one screen fades into the next.
    @State private var contentOpacity = 1.0
    @State private var switching: Task<Void, Never>?

    enum Screen: Hashable {
        /// Each new chat has its own identity, so starting another resets the draft.
        case newChat(UUID, ephemeral: Bool)
        case chat(String)

        var chatID: String? {
            if case .chat(let id) = self { id } else { nil }
        }
    }

    var body: some View {
        GeometryReader { geometry in
            let width = min(geometry.size.width * 0.84, 340)
            let progress = min(1, max(0, (drawerOpen ? width : 0) + drag) / width)
            ZStack(alignment: .leading) {
                // Built only while showing, so a closed drawer isn't in the accessibility tree.
                // It stays until it has slid shut: removed any sooner, it would fade where it
                // stood rather than move with the animation.
                if progress > 0 || closing {
                    ChatDrawer(current: screen.chatID, open: show, newChat: newChat) { id in
                        if screen.chatID == id { newChat(ephemeral: false) }
                    }
                    .frame(width: width)
                    .offset(x: (progress - 1) * width * 0.3)
                    .opacity(0.4 + 0.6 * progress)
                    .allowsHitTesting(drawerOpen)
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { settle(open: false) }
                    .transition(.asymmetric(insertion: .opacity, removal: .identity))
                }
                NavigationStack {
                    content
                        .id(screen)
                        .opacity(contentOpacity)
                        .toolbar { toolbar }
                }
                // Full screen, so the content runs under the bars.
                .ignoresSafeArea(.container)
                .accessibilityHidden(drawerOpen)
                // A rightward pan anywhere on the content pulls the drawer out, while
                // deferring to scrolled horizontal code blocks/tables and text inputs.
                .background {
                    DrawerOpenPan(
                        isEnabled: !drawerOpen && session.settingsPage == nil,
                        onBegan: { translation in
                            dismissKeyboard()
                            drag = max(0, translation)
                        },
                        onChanged: { translation in
                            drag = max(0, translation)
                        },
                        onEnded: { translation, velocity in
                            guard !drawerOpen, drag > 0 else { return }
                            settle(open: DrawerSwipePolicy.shouldOpen(translation: translation, velocity: velocity, drawerWidth: width))
                        },
                        onCancelled: {
                            guard !drawerOpen, drag > 0 else { return }
                            settle(open: false)
                        }
                    )
                }
                .overlay {
                    // Always present, for the same reason: it dims by its opacity alone.
                    Color.black.opacity(0.4 * progress)
                        .ignoresSafeArea()
                        .contentShape(.rect)
                        .onTapGesture { settle(open: false) }
                        // Measured on the screen: the dimmed content moves with the drag, so its
                        // own coordinates would chase the finger and flicker.
                        .gesture(DragGesture(minimumDistance: 8, coordinateSpace: .global)
                            .onChanged { value in drag = min(0, value.translation.width) }
                            .onEnded { value in
                                settle(open: value.translation.width > -width / 3 && value.predictedEndTranslation.width > -width / 2)
                            })
                        .allowsHitTesting(progress > 0)
                        .accessibilityHidden(!drawerOpen)
                        .accessibilityLabel("Close chats")
                        .accessibilityAddTraits(.isButton)
                }
                // A mask that covers the whole screen: a clip would follow this view's frame,
                // which stops at the safe area and cut off the content under the home indicator.
                .mask { RoundedRectangle(cornerRadius: progress > 0 ? 28 : 0).ignoresSafeArea() }
                .offset(x: progress * width)
            }
        }
        .background(palette.background)
        .environment(\.openSettings) { page in session.settingsPage = page }
        // Settings can change what a feature needs, such as an API key or an MCP server.
        .sheet(item: Binding(get: { session.settingsPage }, set: { session.settingsPage = $0 }), onDismiss: {
            Task { await session.features.load() }
        }) { page in
            SettingsView(page: page)
        }
        .onChange(of: session.route, initial: true) { _, route in
            guard case .chat(let id) = route else { return }
            session.settingsPage = nil
            show(id)
            session.route = nil
        }
        .onChange(of: session.settingsPage) { _, page in
            if page != nil { settle(open: false) }
        }
        .sensoryFeedback(.impact(weight: .light), trigger: drawerOpen)
    }

    @ViewBuilder
    private var content: some View {
        switch screen {
        case .newChat(_, let ephemeral):
            NewChatView(ephemeral: ephemeral, open: show)
        case .chat(let id):
            ChatView(chat: session.chat(id))
        }
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button { settle(open: true) } label: {
                Image(systemName: "sidebar.left")
                    .overlay(alignment: .topTrailing) {
                        if hasNews {
                            Circle().fill(palette.tint).frame(width: 7, height: 7).offset(x: 4, y: -3)
                        }
                    }
            }
            .accessibilityLabel(hasNews ? "Chats, new replies" : "Chats")
        }
        if screen.chatID != nil {
            ToolbarItem(placement: .topBarTrailing) {
                Button("New chat", systemImage: "square.and.pencil", action: Haptics.selecting { newChat(ephemeral: false) })
            }
        }
    }

    /// Another chat has an unread reply.
    private var hasNews: Bool {
        session.sessions.sessions.contains { $0.badge == .unread && $0.id != screen.chatID }
    }

    private func show(_ id: String) {
        guard screen != .chat(id) else { return settle(open: false) }
        go(to: .chat(id), loading: session.chat(id))
    }

    private func newChat(ephemeral: Bool) {
        go(to: .newChat(UUID(), ephemeral: ephemeral))
    }

    /// Under the open drawer the new screen is simply there as the drawer slides away.
    /// Otherwise the old screen fades out and the new one in, never both at once: a
    /// transition on the stack's root view doesn't run. A chat not loaded yet gets a
    /// moment to load first, so it arrives with its messages rather than a spinner.
    private func go(to next: Screen, loading chat: ChatStore? = nil) {
        switching?.cancel()
        let underDrawer = drawerOpen
        if !underDrawer { withAnimation(.easeIn(duration: 0.12)) { contentOpacity = 0 } }
        switching = Task {
            let faded = ContinuousClock.now + .milliseconds(underDrawer ? 0 : 120)
            await chat?.load(waitingAtMost: .milliseconds(300))
            try? await Task.sleep(until: faded)
            guard !Task.isCancelled else { return }
            screen = next
            if underDrawer {
                contentOpacity = 1
                settle(open: false)
            } else {
                // Once the new screen has drawn its first frame, which for a long chat takes
                // a while, so the fade isn't spent before anything shows.
                try? await Task.sleep(for: .milliseconds(16))
                withAnimation(.easeOut(duration: 0.2)) { contentOpacity = 1 }
            }
        }
    }

    private func settle(open: Bool) {
        if open { dismissKeyboard() }
        closing = !open && (drawerOpen || drag > 0)
        withAnimation(.spring(response: 0.35, dampingFraction: 0.86)) {
            drawerOpen = open
            drag = 0
        } completion: {
            closing = false
        }
    }
}

/// Puts the keyboard away, wherever it is.
@MainActor
func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}

/// Pure geometry and scroll rules for deciding when a content-area pan opens the drawer.
enum DrawerSwipePolicy {
    static let horizontalSlopeRatio: CGFloat = 1.5
    static let openVelocity: CGFloat = 400
    static let cancelVelocity: CGFloat = -300

    static func hasHorizontalScroll(contentWidth: CGFloat, boundsWidth: CGFloat) -> Bool {
        contentWidth > boundsWidth + 1
    }

    static func shouldBegin(
        translation: CGPoint,
        velocity: CGPoint,
        horizontalScrollOffsetX: CGFloat?,
        horizontalMinOffsetX: CGFloat?
    ) -> Bool {
        if let offsetX = horizontalScrollOffsetX, let minOffsetX = horizontalMinOffsetX, offsetX > minOffsetX + 1 {
            return false
        }
        let speed = hypot(velocity.x, velocity.y)
        let vector = speed >= 40 ? velocity : translation
        return vector.x > 0 && vector.x > abs(vector.y) * horizontalSlopeRatio
    }

    static func shouldOpen(translation: CGFloat, velocity: CGFloat, drawerWidth: CGFloat) -> Bool {
        if velocity > openVelocity { return true }
        if velocity < cancelVelocity { return false }
        return translation > drawerWidth / 3
    }
}

/// Attaches a UIKit pan recognizer to the window so rightward swipes from anywhere
/// on the content area open the drawer, while deferring to scrolled horizontal
/// scroll views, text inputs, and presented sheets or popovers.
private struct DrawerOpenPan: UIViewRepresentable {
    var isEnabled: Bool
    var onBegan: (CGFloat) -> Void
    var onChanged: (CGFloat) -> Void
    var onEnded: (CGFloat, CGFloat) -> Void
    var onCancelled: () -> Void

    func makeUIView(context: Context) -> Watcher {
        let watcher = Watcher()
        watcher.isUserInteractionEnabled = false
        return watcher
    }

    func updateUIView(_ watcher: Watcher, context: Context) {
        watcher.isEnabled = isEnabled
        watcher.onBegan = onBegan
        watcher.onChanged = onChanged
        watcher.onEnded = onEnded
        watcher.onCancelled = onCancelled
    }

    final class Watcher: UIView, UIGestureRecognizerDelegate {
        var isEnabled = true
        var onBegan: (CGFloat) -> Void = { _ in }
        var onChanged: (CGFloat) -> Void = { _ in }
        var onEnded: (CGFloat, CGFloat) -> Void = { _, _ in }
        var onCancelled: () -> Void = {}

        private weak var touchedHorizontalScrollView: UIScrollView?

        private lazy var pan: UIPanGestureRecognizer = {
            let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
            pan.maximumNumberOfTouches = 1
            pan.cancelsTouchesInView = true
            pan.delegate = self
            return pan
        }()

        override func didMoveToWindow() {
            super.didMoveToWindow()
            pan.view?.removeGestureRecognizer(pan)
            window?.addGestureRecognizer(pan)
        }

        private var hasPresentedOverlay: Bool {
            window?.rootViewController?.presentedViewController != nil
        }

        @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
            let translation = recognizer.translation(in: window).x
            switch recognizer.state {
            case .began:
                onBegan(translation)
            case .changed:
                onChanged(translation)
            case .ended:
                onEnded(translation, recognizer.velocity(in: window).x)
                touchedHorizontalScrollView = nil
            case .cancelled, .failed:
                onCancelled()
                touchedHorizontalScrollView = nil
            default:
                break
            }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            touchedHorizontalScrollView = nil
            guard isEnabled, !hasPresentedOverlay, touch.window === window else { return false }
            var current = touch.view
            while let view = current {
                if view is UITextInput || view is UISlider || view is UISwitch {
                    return false
                }
                if touchedHorizontalScrollView == nil,
                   let scrollView = view as? UIScrollView,
                   DrawerSwipePolicy.hasHorizontalScroll(
                       contentWidth: scrollView.contentSize.width,
                       boundsWidth: scrollView.bounds.width
                   )
                {
                    touchedHorizontalScrollView = scrollView
                }
                current = view.superview
            }
            return true
        }

        override func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard isEnabled, !hasPresentedOverlay else { return false }
            let translation = pan.translation(in: window)
            let velocity = pan.velocity(in: window)
            let horizontal = touchedHorizontalScrollView
            return DrawerSwipePolicy.shouldBegin(
                translation: translation,
                velocity: velocity,
                horizontalScrollOffsetX: horizontal?.contentOffset.x,
                horizontalMinOffsetX: horizontal.map { -$0.adjustedContentInset.left }
            )
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldBeRequiredToFailBy otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            guard isEnabled, !hasPresentedOverlay else { return false }
            return otherGestureRecognizer is UIPanGestureRecognizer && otherGestureRecognizer.view is UIScrollView
        }
    }
}
