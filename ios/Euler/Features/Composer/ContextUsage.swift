import EulerAPI
import Foundation

/// How full a model's context is. A port of ui/lib/contextUsage.ts, with the
/// same thresholds and rules.
struct ContextUsage: Equatable {
    var used: Int
    var limit: Int
    var nearLimit: Bool

    private static let shownFrom = 0.5
    private static let nearLimitFrom = 0.85

    /// The share of the limit in use, at most 1.
    var fraction: Double { min(Double(used) / Double(limit), 1) }

    /// "18K of 33K tokens", rounded as the web rounds.
    var label: String {
        let compact = IntegerFormatStyle<Int>().notation(.compactName).rounded(rule: .toNearestOrAwayFromZero)
        return "\(used.formatted(compact)) of \(limit.formatted(compact)) tokens"
    }

    /// Nil below half or without a known limit.
    ///
    /// The latest call's input and output are what the next turn starts from. Ollama
    /// drops old messages from a prompt that doesn't fit and reports only what is
    /// left, so there the largest earlier input still in the chat counts too.
    static func measure(_ history: [Euler_V1_Message], live: [Euler_V1_Step], model: Euler_V1_Model?) -> ContextUsage? {
        guard let model, model.contextLimit > 0 else { return nil }
        let calls = (history.lazy.flatMap(\.steps) + live).compactMap(mainCallTokens)
        guard let latest = calls.last else { return nil }
        var used = latest.input + latest.output
        if model.provider == .ollama { used = calls.reduce(used) { max($0, $1.input) } }
        let limit = Int(model.contextLimit)
        let share = Double(used) / Double(limit)
        guard share >= shownFrom else { return nil }
        return ContextUsage(used: used, limit: limit, nearLimit: share >= nearLimitFrom)
    }

    /// Tokens of a finished model call by the main agent, or nil for other steps.
    private static func mainCallTokens(_ step: Euler_V1_Step) -> (input: Int, output: Int)? {
        guard step.kind == .llmCall, step.status == .done,
              step.agentName.isEmpty || step.agentName == mainAgentName,
              step.metrics.hasPromptTokens
        else { return nil }
        return (Int(step.metrics.promptTokens), Int(step.metrics.outputTokens))
    }

    /// The main agent's name in steps (src/agents/agentNames.ts).
    private static let mainAgentName = "general_agent"
}
