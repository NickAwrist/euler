import EulerAPI
import SwiftUI

/// A ring at the end of the composer's bottom row showing how full the chat's context
/// is. A view of its own, so the composer doesn't redraw as the chat grows.
struct ContextIndicator: View {
    static let width: CGFloat = 44

    let chat: ChatStore
    let model: Euler_V1_Model?

    var body: some View {
        if let usage = ContextUsage.measure(chat.history, live: chat.live.steps, model: model) {
            ContextRing(usage: usage)
        }
    }
}

/// The ring, with the numbers beside it after a tap, as on the web. The system popover
/// doesn't fit here: this close to the screen's edge its arrow runs into its corner.
private struct ContextRing: View {
    let usage: ContextUsage
    @Environment(\.palette) private var palette
    @State private var open = false

    var body: some View {
        HStack(spacing: 0) {
            Spacer(minLength: 0)
            if open {
                Text(usage.label)
                    .font(.footnote)
                    .lineLimit(1)
                    .minimumScaleFactor(0.4)
                    .foregroundStyle(palette.foreground)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(palette.surface, in: .rect(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).stroke(palette.border))
                    // The button's value already says this.
                    .accessibilityHidden(true)
                    .transition(.opacity)
            }
            Button { open.toggle() } label: {
                ZStack {
                    Circle().stroke(palette.border, lineWidth: 2)
                    Circle()
                        .trim(from: 0, to: usage.fraction)
                        .stroke(usage.nearLimit ? Palette.ephemeral : palette.muted, lineWidth: 2)
                        .rotationEffect(.degrees(-90))
                }
                .frame(width: 12, height: 12)
                .frame(width: ContextIndicator.width)
                .frame(maxHeight: .infinity)
                .contentShape(.rect)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Context")
            .accessibilityValue(usage.label)
            .background { if open { OutsideTouches { open = false } } }
        }
        .animation(.easeOut(duration: 0.15), value: open)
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
