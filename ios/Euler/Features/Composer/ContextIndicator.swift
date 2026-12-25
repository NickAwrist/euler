import EulerAPI
import SwiftUI

/// A ring at the end of the message box's bottom row showing how full the chat's
/// context is. It overlays the whole box, so its numbers can float above it. A view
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

/// The ring, with its numbers above the message box while touched and shortly after. The
/// system popover doesn't fit here: this close to the screen's edge its arrow runs
/// into its corner.
private struct ContextRing: View {
    let usage: ContextUsage
    @Environment(\.palette) private var palette
    @State private var shown = false
    @State private var pressing = false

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
        .overlay(alignment: .topTrailing) {
            // The guide goes on a container: on a view inside the condition it has no effect.
            ZStack { if shown { numbers.transition(.opacity) } }
                .alignmentGuide(.top) { $0[.bottom] + 5 }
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

    private var numbers: some View {
        Text(usage.label)
            .font(.caption2)
            .lineLimit(1)
            .minimumScaleFactor(0.4)
            .foregroundStyle(palette.foreground)
            .padding(.horizontal, 7)
            .padding(.vertical, 4.5)
            .background(
                palette.surface.shadow(.drop(color: .black.opacity(0.27), radius: 6, y: 3)),
                in: .rect(cornerRadius: 6)
            )
            .overlay(RoundedRectangle(cornerRadius: 6).strokeBorder(palette.border))
            .allowsHitTesting(false)
            // The button's value already says this.
            .accessibilityHidden(true)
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
