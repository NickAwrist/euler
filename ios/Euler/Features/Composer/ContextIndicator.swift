import EulerAPI
import SwiftUI

/// A ring at the end of the message box's bottom row showing how full the chat's
/// context is. It overlays the whole box, so its numbers can float over it. A view
/// of its own, so the composer doesn't redraw as the chat grows.
struct ContextIndicator: View {
    static let size = CGSize(width: 44, height: 42)

    let chat: ChatStore
    let model: Euler_V1_Model?

    var body: some View {
        if let usage = ContextUsage.measure(chat.history, live: chat.live.steps, model: model) {
            ContextRing(usage: usage)
        }
    }
}

/// The ring, with its numbers pointing at it while touched and shortly after. The
/// system popover doesn't fit here: this close to the screen's edge its arrow runs
/// into its corner.
private struct ContextRing: View {
    let usage: ContextUsage
    @Environment(\.palette) private var palette
    @State private var shown = false
    @State private var pressing = false

    /// From the message box's bottom trailing corner to the ring's center.
    private static let centerInset = CGSize(
        width: ContextIndicator.size.width / 2 + 2, height: ContextIndicator.size.height / 2
    )

    var body: some View {
        Button {
            shown = true
        } label: {
            ZStack {
                Circle().stroke(palette.border, lineWidth: 2)
                Circle()
                    .trim(from: 0, to: usage.fraction)
                    .stroke(usage.nearLimit ? Palette.ephemeral : palette.muted, lineWidth: 2)
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 12, height: 12)
            .frame(width: ContextIndicator.size.width, height: ContextIndicator.size.height)
            .contentShape(.rect)
        }
        .buttonStyle(PressReportingStyle(pressing: $pressing))
        .accessibilityLabel("Context")
        .accessibilityValue(usage.label)
        .background { if shown { OutsideTouches { shown = false } } }
        // Centers the ring under the send button.
        .padding(.trailing, 2)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing)
        // Behind the ring, so its shadow doesn't darken the ring.
        .background(alignment: .bottomTrailing) {
            if shown { numbers.padding(.bottom, Self.centerInset.height + 10).transition(.opacity) }
        }
        .animation(.easeOut(duration: 0.15), value: shown)
        .onChange(of: pressing) { if pressing { shown = true } }
        // Counts from the finger lifting.
        .task(id: shown && !pressing) {
            guard shown, !pressing else { return }
            try? await Task.sleep(for: .seconds(3))
            if !Task.isCancelled { shown = false }
        }
    }

    /// The arrow is long enough that a finger holding the ring leaves the numbers in view.
    private var bubble: Bubble { Bubble(arrow: CGSize(width: 12, height: 16), arrowInset: Self.centerInset.width) }

    private var numbers: some View {
        Text(usage.label)
            .font(.caption2)
            .lineLimit(1)
            .minimumScaleFactor(0.4)
            .foregroundStyle(palette.foreground)
            .padding(.horizontal, 7)
            .padding(.vertical, 4.5)
            .padding(.bottom, bubble.arrow.height)
            // Lighter than the message box, with a rim in the box's color, to stand out
            // from it and the send button.
            .background(palette.border, in: bubble)
            .overlay(bubble.stroke(palette.muted.opacity(0.5)))
            .background(
                palette.surface.shadow(.drop(color: .black.opacity(0.8), radius: 7, y: 4)),
                in: bubble.stroke(style: StrokeStyle(lineWidth: 5, lineJoin: .round))
            )
            .fixedSize(horizontal: false, vertical: true)
            .allowsHitTesting(false)
            // The button's value already says this.
            .accessibilityHidden(true)
    }
}

/// A rounded box with an arrow under it, pointing down at `arrowInset` from the trailing edge.
private nonisolated struct Bubble: Shape {
    let arrow: CGSize
    let arrowInset: CGFloat

    func path(in rect: CGRect) -> Path {
        let box = CGRect(x: rect.minX, y: rect.minY, width: rect.width, height: rect.height - arrow.height)
        let x = rect.maxX - arrowInset
        var tip = Path()
        tip.move(to: CGPoint(x: x - arrow.width / 2, y: box.maxY))
        tip.addLine(to: CGPoint(x: x, y: rect.maxY))
        tip.addLine(to: CGPoint(x: x + arrow.width / 2, y: box.maxY))
        tip.closeSubpath()
        return Path(roundedRect: box, cornerRadius: 6).union(tip)
    }
}

/// Draws the label as it is and reports whether a finger is on it.
private struct PressReportingStyle: ButtonStyle {
    @Binding var pressing: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.onChange(of: configuration.isPressed) { _, pressed in pressing = pressed }
    }
}

/// Calls `action` when a touch lands anywhere in the window but on this view,
/// without taking the touch from what it lands on.
private struct OutsideTouches: UIViewRepresentable {
    let action: () -> Void

    func makeUIView(context: Context) -> Watcher {
        let watcher = Watcher()
        watcher.isUserInteractionEnabled = false
        return watcher
    }

    func updateUIView(_ watcher: Watcher, context: Context) {
        watcher.action = action
    }

    final class Watcher: UIView, UIGestureRecognizerDelegate {
        var action: () -> Void = {}
        private lazy var touch: UILongPressGestureRecognizer = {
            let touch = UILongPressGestureRecognizer(target: self, action: #selector(touched))
            touch.minimumPressDuration = 0
            touch.cancelsTouchesInView = false
            touch.delaysTouchesEnded = false
            touch.delegate = self
            return touch
        }()

        override func didMoveToWindow() {
            super.didMoveToWindow()
            touch.view?.removeGestureRecognizer(touch)
            window?.addGestureRecognizer(touch)
        }

        @objc private func touched() {
            if touch.state == .began { action() }
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            !bounds.contains(touch.location(in: self))
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            true
        }
    }
}
