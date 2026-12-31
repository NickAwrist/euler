import EulerAPI
import SwiftProtobuf
import SwiftUI

/// A turn’s calls in execution order, with payloads disclosed inline.
struct TraceView: View {
    let steps: [Euler_V1_Step]
    @Environment(\.palette) private var palette
    @State private var opened: TraceText?

    /// Steps the trace lists; the final "complete" marker says nothing on its own.
    static func displayed(_ steps: [Euler_V1_Step]) -> [Euler_V1_Step] {
        steps.filter { $0.kind == .llmCall || $0.kind == .toolCall || $0.kind == .error }
    }

    var body: some View {
        let shown = Self.displayed(steps)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                TraceSummary(steps: shown)
                    .padding(.bottom, 18)
                ForEach(shown.indices, id: \.self) { index in
                    TraceStepRow(step: shown[index], isLast: index == shown.count - 1) { opened = $0 }
                }
            }
            .padding(16)
        }
        .background(palette.background)
        .navigationTitle("Execution Trace")
        .navigationBarTitleDisplayMode(.inline)
        .navigationDestination(item: $opened) { TraceTextView(content: $0) }
    }
}

/// Text too long for its preview, opened on a page of its own.
private struct TraceText: Hashable, Identifiable {
    let title: String
    let text: String
    var monospaced = true

    var id: Self { self }
}

private struct TraceTextView: View {
    let content: TraceText
    @Environment(\.palette) private var palette

    var body: some View {
        SelectableText(
            text: content.text,
            monospaced: content.monospaced,
            color: UIColor(palette.foreground),
            tint: UIColor(palette.tint)
        )
        .ignoresSafeArea(edges: .bottom)
        .background(palette.background)
        .navigationTitle(content.title)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { ToolbarItem(placement: .topBarTrailing) { CopyButton(text: content.text) } }
    }
}

private struct TraceSummary: View {
    let steps: [Euler_V1_Step]
    @Environment(\.palette) private var palette

    var body: some View {
        let calls = steps.filter { $0.kind == .llmCall && $0.hasMetrics }.map(\.metrics)
        let cost = calls.compactMap { $0.hasCost ? $0.cost : nil }.reduce(0, +)
        let input = calls.map { Int($0.promptTokens) }.reduce(0, +)
        let output = calls.map { Int($0.outputTokens) }.reduce(0, +)
        let duration = steps.compactMap(\.duration).reduce(0, +)
        let models = steps.filter { $0.kind == .llmCall }
        let tools = steps.filter { $0.kind == .toolCall }
        let modelTime = models.compactMap(\.duration).reduce(0, +)
        let toolTime = tools.compactMap(\.duration).reduce(0, +)
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .firstTextBaseline) {
                if duration > 0 {
                    Text(Format.duration(milliseconds: duration))
                        .font(.title.weight(.semibold))
                }
                Spacer()
                if cost > 0 {
                    Text(cost.formatted(.currency(code: "USD").precision(.fractionLength(2...4))))
                        .font(.headline)
                }
            }
            if modelTime + toolTime > 0 {
                GeometryReader { proxy in
                    HStack(spacing: 0) {
                        palette.tint.frame(width: proxy.size.width * modelTime / (modelTime + toolTime))
                        Palette.default.mark
                    }
                }
                .frame(height: 6)
                .clipShape(.capsule)
                .accessibilityHidden(true)
            }
            ViewThatFits(in: .horizontal) {
                HStack {
                    breakdown(models.count, "model", modelTime, palette.tint)
                    Spacer()
                    breakdown(tools.count, "tool", toolTime, Palette.default.mark)
                }
                VStack(alignment: .leading, spacing: 6) {
                    breakdown(models.count, "model", modelTime, palette.tint)
                    breakdown(tools.count, "tool", toolTime, Palette.default.mark)
                }
            }
            if input + output > 0 {
                Divider().overlay(palette.borderSubtle)
                HStack {
                    Text("\(input.formatted(.number.notation(.compactName))) tokens in")
                    Spacer()
                    Text("\(output.formatted(.number.notation(.compactName))) tokens out")
                }
                .font(.subheadline)
                .foregroundStyle(palette.muted)
            }
        }
        .monospacedDigit()
        .foregroundStyle(palette.foreground)
        .padding(16)
        .background(palette.surface, in: .rect(cornerRadius: 18))
    }

    private func breakdown(_ count: Int, _ type: String, _ time: Double, _ color: Color) -> some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text("\(count) \(type) \(count == 1 ? "call" : "calls")")
            if time > 0 {
                Text(Format.duration(milliseconds: time)).foregroundStyle(palette.muted)
            }
        }
        .font(.caption.weight(.medium))
        .accessibilityElement(children: .combine)
    }
}

private struct TraceStepRow: View {
    let step: Euler_V1_Step
    let isLast: Bool
    let open: (TraceText) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.typography) private var typography
    @State private var expanded = false

    private var failed: Bool { step.kind == .error || step.status == .error || step.hasError }
    private var color: Color { failed ? .red : step.kind == .toolCall ? Palette.default.mark : palette.tint }
    private var hasDetails: Bool {
        !step.thinking.isEmpty || !step.args.fields.isEmpty || !step.result.isEmpty || step.hasMetrics
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if hasDetails {
                Button { expanded.toggle() } label: { header }
                    .buttonStyle(.plain)
                    .accessibilityValue(expanded ? "Expanded" : "Collapsed")
            } else {
                header
            }
            VStack(alignment: .leading, spacing: 10) {
                if step.hasError {
                    Text(step.error).font(.footnote).foregroundStyle(.red).textSelection(.enabled)
                }
                if expanded {
                    details
                } else if let command = step.args.fields["command"] {
                    Text(command.displayText)
                        .font(typography.code(size: 13))
                        .foregroundStyle(palette.foreground)
                        .lineLimit(2)
                } else if !step.result.isEmpty {
                    Text(step.result)
                        .font(.subheadline)
                        .foregroundStyle(palette.muted)
                        .lineLimit(2)
                }
            }
            .padding(.leading, expanded ? 26 : 46)
            .padding(.bottom, 16)
        }
        .background(alignment: .topLeading) {
            if !isLast {
                Rectangle().fill(palette.border)
                    .frame(width: 1)
                    .padding(.leading, 16)
                    .padding(.top, 42)
                    .padding(.bottom, -4)
            }
        }
    }

    private var header: some View {
        HStack(spacing: 14) {
            Image(systemName: symbol)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(color)
                .frame(width: 32, height: 32)
                .background(color.opacity(0.13), in: .circle)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(step.kind == .toolCall && !step.hasLabel ? typography.code(size: 14).weight(.semibold) : .body.weight(.semibold))
                    .foregroundStyle(palette.foreground)
                    .lineLimit(expanded ? nil : 2)
                if step.kind == .llmCall, step.hasAgentName { Text(step.agentName) }
                if step.hasJobID { Text("Background job") }
            }
            .font(.caption)
            Spacer(minLength: 0)
            if step.status == .running {
                ProgressView().controlSize(.small).accessibilityLabel("Running")
            } else if let duration = step.duration {
                Text(Format.duration(milliseconds: duration)).font(.subheadline.monospacedDigit())
            }
            if hasDetails {
                Image(systemName: expanded ? "chevron.down" : "chevron.right")
                    .font(.caption.weight(.semibold))
            }
        }
        .foregroundStyle(palette.muted)
        .frame(minHeight: 46)
        .contentShape(.rect)
    }

    private var symbol: String {
        if failed { return "exclamationmark.triangle.fill" }
        if step.kind == .llmCall { return "sparkles" }
        if step.toolName == "bash" { return "terminal" }
        return step.toolName.hasPrefix("mcp__") ? "powerplug" : "wrench.and.screwdriver"
    }

    @ViewBuilder
    private var details: some View {
        if step.hasThinking, !step.thinking.isEmpty {
            TraceBlock(label: "Thinking", copies: step.thinking) {
                CappedText(title: "Thinking", text: step.thinking, monospaced: false, open: open)
            }
        }
        if step.hasArgs, !step.args.fields.isEmpty {
            TraceBlock(label: "Arguments", copies: step.args.prettyJSON) {
                // Each argument under its name, so a command reads as typed rather than as escaped JSON.
                ForEach(step.args.fields.keys.sorted(), id: \.self) { name in
                    VStack(alignment: .leading, spacing: 2) {
                        Text(name).font(typography.code(size: 11)).foregroundStyle(palette.muted)
                        CappedText(title: name, text: step.args.fields[name]?.displayText ?? "", open: open)
                    }
                }
            }
        }
        if step.hasResult, !step.result.isEmpty {
            TraceBlock(label: "Result", copies: step.result) {
                // A tool's output is set as code; a model's is what it wrote.
                CappedText(title: "Result", text: step.result, monospaced: step.kind == .toolCall, open: open)
            }
        }
        if let metrics {
            Text(metrics).font(.caption.monospacedDigit()).foregroundStyle(palette.muted)
        }
    }

    private var title: String {
        switch step.kind {
        case .toolCall: step.hasLabel ? step.label : step.toolName
        case .llmCall: "Model call"
        case .error: "Error"
        default: "Step"
        }
    }

    /// A model call's tokens, speed and cost on one line.
    private var metrics: String? {
        guard step.hasMetrics else { return nil }
        let metrics = step.metrics
        var parts: [String] = []
        if metrics.hasPromptTokens { parts.append("\(metrics.promptTokens.formatted()) in") }
        if metrics.hasCachedTokens { parts.append("\(metrics.cachedTokens.formatted()) cached") }
        if metrics.hasOutputTokens { parts.append("\(metrics.outputTokens.formatted()) out") }
        if metrics.hasTokensPerSecond { parts.append("\(Int(metrics.tokensPerSecond)) tok/s") }
        if metrics.hasCost { parts.append(metrics.cost.formatted(.currency(code: "USD").precision(.fractionLength(2...5)))) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }
}

/// A labeled, inset block of a step's text with a button to copy all of it.
private struct TraceBlock<Content: View>: View {
    let label: String
    let copies: String
    @ViewBuilder let content: Content
    @Environment(\.palette) private var palette

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(label)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(palette.muted)
                Spacer()
                CopyButton(text: copies, label: "Copy \(label.lowercased())")
            }
            content
        }
        .padding(.leading, 10)
        .padding(.trailing, 4)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(palette.surface, in: .rect(cornerRadius: 10))
    }
}

/// Text held to a few lines in its preview; longer text opens on its own page,
/// where any part of it can be selected.
private struct CappedText: View {
    let title: String
    let text: String
    var monospaced = true
    let open: (TraceText) -> Void
    @Environment(\.palette) private var palette
    @Environment(\.typography) private var typography

    private static let lines = 10

    var body: some View {
        let count = text.split(separator: "\n", omittingEmptySubsequences: false).count
        VStack(alignment: .leading, spacing: 6) {
            Text(text)
                .font(monospaced ? typography.code(size: 12.5) : .footnote)
                .foregroundStyle(palette.foreground.opacity(monospaced ? 1 : 0.8))
                .lineLimit(Self.lines)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
            // Wrapped lines count too, so long text on few lines also opens.
            if count > Self.lines || text.count > 600 {
                Button {
                    open(TraceText(title: title, text: text, monospaced: monospaced))
                } label: {
                    HStack(spacing: 4) {
                        Text(count > Self.lines ? "Show all \(count) lines" : "Show all")
                        Image(systemName: "chevron.right").font(.caption2)
                    }
                    .font(.caption.weight(.medium))
                    .foregroundStyle(palette.tint)
                    .contentShape(.rect)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.trailing, 6)
    }
}

extension Euler_V1_Step {
    /// How long the step ran, once it has ended.
    var duration: Double? {
        hasEndedAt ? max(0, endedAt.milliseconds - startedAt.milliseconds) : nil
    }
}
