import EulerAPI
import Testing
@testable import Euler

/// The same cases as tests/unit/ui/contextUsage.test.ts.
struct ContextUsageTests {
    private func call(
        _ input: UInt32?, _ output: UInt32 = 0, agent: String = "general_agent",
        kind: Euler_V1_Step.Kind = .llmCall, status: Euler_V1_Step.Status = .done
    ) -> Euler_V1_Step {
        var step = Euler_V1_Step()
        step.kind = kind
        step.status = status
        step.agentName = agent
        if let input { step.metrics.promptTokens = input }
        step.metrics.outputTokens = output
        return step
    }

    private func reply(_ steps: Euler_V1_Step...) -> Euler_V1_Message {
        var message = Euler_V1_Message()
        message.role = .assistant
        message.steps = steps
        return message
    }

    private func model(_ limit: UInt32?, _ provider: Euler_V1_ModelProvider = .openrouter) -> Euler_V1_Model {
        var model = Euler_V1_Model()
        model.provider = provider
        if let limit { model.contextLimit = limit }
        return model
    }

    private func measure(
        _ history: [Euler_V1_Message], live: [Euler_V1_Step] = [], _ model: Euler_V1_Model?
    ) -> ContextUsage? {
        ContextUsage.measure(history, live: live, model: model)
    }

    @Test func appearsAtExactlyHalfAndTurnsNearFullAt85Percent() {
        func at(_ input: UInt32, _ output: UInt32 = 0) -> ContextUsage? {
            measure([reply(call(input, output))], model(1000))
        }
        #expect(at(499) == nil)
        #expect(at(499, 1) == ContextUsage(used: 500, limit: 1000, nearLimit: false))
        #expect(at(849)?.nearLimit == false)
        #expect(at(850)?.nearLimit == true)
        #expect(at(1200) == ContextUsage(used: 1200, limit: 1000, nearLimit: true))
        #expect(at(1200)?.fraction == 1)
    }

    @Test func needsAKnownLimitAndAMeasuredCall() {
        let history = [reply(call(900))]
        #expect(measure(history, nil) == nil)
        #expect(measure(history, model(nil)) == nil)
        #expect(measure([], model(1000)) == nil)
        #expect(measure([reply(call(nil))], model(1000)) == nil)
    }

    @Test func measuresTheMainAgentsLatestFinishedCallWithoutSumming() {
        let history = [reply(call(500, 50), call(600, 20))]
        #expect(measure(history, model(1000))?.used == 620)
        let live = [
            call(700, 10),
            call(990, agent: "subagent"),
            call(990, kind: .toolCall),
            call(990, status: .error),
            call(nil, status: .running),
        ]
        #expect(measure(history, live: live, model(1000))?.used == 710)
    }

    @Test func aStepWithoutAnAgentIsTheMainAgents() {
        #expect(measure([reply(call(600, agent: ""))], model(1000))?.used == 600)
    }

    @Test func cachedTokensAreAlreadyPartOfTheInput() {
        var cached = call(600, 10)
        cached.metrics.cachedTokens = 590
        #expect(measure([reply(cached)], model(1000))?.used == 610)
    }

    @Test func followsTheSelectedModelsLimit() {
        let history = [reply(call(600))]
        #expect(measure(history, model(1000))?.limit == 1000)
        #expect(measure(history, model(2000)) == nil)
    }

    @Test func followsWhatIsLeftAfterHistoryIsCutNotReplacedReplies() {
        var replaced = Euler_V1_MessageVersion()
        replaced.steps = [call(950)]
        var regenerated = reply()
        regenerated.versions = [replaced]
        #expect(measure([reply(call(550)), regenerated], model(1000))?.used == 550)
    }

    @Test func stillShowsAnOllamaChatAsFullOnceOllamaDropsOldMessages() {
        let history = [reply(call(900, 50)), reply(call(300, 10))]
        #expect(measure(history, model(1000, .ollama)) == ContextUsage(used: 900, limit: 1000, nearLimit: true))
        // Hosted prompts shrink only when reasoning from finished turns is left out.
        #expect(measure(history, model(1000)) == nil)
        #expect(measure(Array(history.dropFirst()), model(1000, .ollama)) == nil)
    }

    @Test func labelRoundsAsTheWebDoes() {
        #expect(ContextUsage(used: 18_000, limit: 32_768, nearLimit: false).label == "18K of 33K tokens")
        // The default rounding would say 32K. No decimals, whose mark follows the region.
        #expect(ContextUsage(used: 32_500, limit: 1_000_000, nearLimit: false).label == "33K of 1M tokens")
    }
}
