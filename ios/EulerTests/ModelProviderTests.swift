import Connect
import EulerAPI
import Foundation
import Testing
@testable import Euler

struct ModelProviderTests {
    private func model(
        _ id: String, _ provider: Euler_V1_ModelProvider, lab: String = "", favorite: Bool = false,
        configured: Bool = true, created: Int64? = nil
    ) -> Euler_V1_Model {
        var model = Euler_V1_Model()
        model.id = id
        model.name = id
        model.provider = provider
        model.lab = lab
        model.favorite = favorite
        model.configured = configured
        for prefix in ["openrouter:", "vercel_gateway:"] where id.hasPrefix(prefix) {
            model.route = String(id.dropFirst(prefix.count))
        }
        if let created { model.created = .init(seconds: created) }
        return model
    }

    @Test func groupsByProviderAndLabWithConfiguredFavoritesFirst() {
        let groups = ModelProviderGroup.groups([
            model("qwen3:8b", .ollama, lab: "Ollama", favorite: true),
            model("openrouter:anthropic/claude", .openrouter, lab: "Anthropic"),
            model("openrouter:google/gemini", .openrouter, lab: "Google", favorite: true, configured: false),
            model("chatgpt:gpt", .chatgpt, lab: "OpenAI"),
        ])
        #expect(groups.map(\.name) == ["Favorites", "Anthropic", "ChatGPT", "Google", "Ollama"])
        #expect(groups[0].models.map(\.id) == ["qwen3:8b"])
        #expect(groups.map(\.icon) == [nil, .claude, .codex, .gemini, .ollama])
    }

    @Test func groupsSharingANameKeepAFixedOrder() {
        let models = [
            model("vercel_gateway:anthropic/claude", .vercelGateway, lab: "Anthropic"),
            model("openrouter:anthropic/claude", .openrouter, lab: "Anthropic"),
            model("openrouter:meta-llama/llama", .openrouter, lab: "Meta"),
            model("openrouter:meta/muse", .openrouter, lab: "Meta"),
        ]
        // The order used to change between calls, so one call could pass by luck.
        for _ in 0..<50 {
            let groups = ModelProviderGroup.groups(models).dropFirst()
            #expect(groups.map(\.name) == ["Anthropic (OpenRouter)", "Anthropic (Vercel)", "Meta (OpenRouter)", "Meta (OpenRouter)"])
            #expect(groups.map(\.id) == ["openrouter:anthropic", "vercel_gateway:anthropic", "openrouter:meta", "openrouter:meta-llama"])
        }
    }

    @Test func sortsFavoritesThenNewestThenName() {
        let group = ModelProviderGroup.groups([
            model("openrouter:openai/b", .openrouter, lab: "OpenAI", created: 1),
            model("openrouter:openai/a", .openrouter, lab: "OpenAI", created: 1),
            model("openrouter:openai/new", .openrouter, lab: "OpenAI", created: 5),
            model("openrouter:openai/star", .openrouter, lab: "OpenAI", favorite: true),
        ])[1]
        #expect(group.models.map(\.id) == ["openrouter:openai/star", "openrouter:openai/new", "openrouter:openai/a", "openrouter:openai/b"])
    }

    @Test func iconsForLabsWithoutALogoFallBackToInitials() {
        #expect(ProviderIconAsset.forModel(model("openrouter:x-ai/grok", .openrouter, lab: "xAI")) == .xai)
        #expect(ProviderIconAsset.forModel(model("openrouter:cohere/command", .openrouter, lab: "Cohere")) == nil)
        #expect(ProviderIconAsset.forModelID("openrouter:anthropic/claude-gone") == .claude)
        #expect(ProviderIconAsset.forModelID("chatgpt:gpt-gone") == .codex)
        #expect(ProviderIconAsset.forModelID("llama3:8b") == .ollama)
    }

    @Test func onlyUnconfiguredOpenRouterModelsNeedSetup() {
        #expect(model("openrouter:openai/gpt", .openrouter, configured: false).needsSetup)
        #expect(!model("chatgpt:gpt", .chatgpt, configured: false).needsSetup)
    }

    @Test func greetsByFirstNameButNotByEmail() {
        #expect(WelcomeGreeting.firstName("  Ada Lovelace ") == "Ada")
        #expect(WelcomeGreeting.firstName("ada@example.com") == nil)
        #expect(WelcomeGreeting.firstName("") == nil)
    }

    @Test @MainActor func opensOnTheDefaultQuestionThenChangesIt() {
        let first = WelcomeGreeting.next()
        let second = WelcomeGreeting.next()
        #expect(WelcomeGreeting.questions.contains(first.question))
        #expect(second.question != first.question)
    }
}

private final class FakeModelServiceClient: Euler_V1_ModelServiceClientInterface, @unchecked Sendable {
    var response: Euler_V1_ListModelsResponse
    var delay: Duration = .zero
    private(set) var listCalls = 0

    init(models: [Euler_V1_Model]) {
        var response = Euler_V1_ListModelsResponse()
        response.models = models
        self.response = response
    }

    func listModels(request: Euler_V1_ListModelsRequest, headers: Headers) async -> ResponseMessage<Euler_V1_ListModelsResponse> {
        listCalls += 1
        if delay > .zero { try? await Task.sleep(for: delay) }
        return ResponseMessage(code: .ok, headers: [:], result: .success(response), trailers: [:])
    }

    func setFavorite(request: Euler_V1_SetFavoriteRequest, headers: Headers) async -> ResponseMessage<Euler_V1_SetFavoriteResponse> {
        ResponseMessage(code: .ok, headers: [:], result: .success(.init()), trailers: [:])
    }
}

private final class FakePreferenceServiceClient: Euler_V1_PreferenceServiceClientInterface, @unchecked Sendable {
    var preferences: Euler_V1_UserPreferences

    init(preferences: Euler_V1_UserPreferences) {
        self.preferences = preferences
    }

    func getPreferences(request: Euler_V1_GetPreferencesRequest, headers: Headers) async -> ResponseMessage<Euler_V1_GetPreferencesResponse> {
        var response = Euler_V1_GetPreferencesResponse()
        response.preferences = preferences
        return ResponseMessage(code: .ok, headers: [:], result: .success(response), trailers: [:])
    }

    func updatePreferences(request: Euler_V1_UpdatePreferencesRequest, headers: Headers) async -> ResponseMessage<Euler_V1_UpdatePreferencesResponse> {
        var response = Euler_V1_UpdatePreferencesResponse()
        response.preferences = preferences
        return ResponseMessage(code: .ok, headers: [:], result: .success(response), trailers: [:])
    }

    func putPermissionRule(request: Euler_V1_PutPermissionRuleRequest, headers: Headers) async -> ResponseMessage<Euler_V1_PutPermissionRuleResponse> {
        ResponseMessage(code: .ok, headers: [:], result: .success(.init()), trailers: [:])
    }

    func deletePermissionRule(request: Euler_V1_DeletePermissionRuleRequest, headers: Headers) async -> ResponseMessage<Euler_V1_DeletePermissionRuleResponse> {
        ResponseMessage(code: .ok, headers: [:], result: .success(.init()), trailers: [:])
    }

    func listPermissionTools(request: Euler_V1_ListPermissionToolsRequest, headers: Headers) async -> ResponseMessage<Euler_V1_ListPermissionToolsResponse> {
        ResponseMessage(code: .ok, headers: [:], result: .success(.init()), trailers: [:])
    }

    func getEnvironment(request: Euler_V1_GetEnvironmentRequest, headers: Headers) async -> ResponseMessage<Euler_V1_GetEnvironmentResponse> {
        ResponseMessage(code: .ok, headers: [:], result: .success(.init()), trailers: [:])
    }
}

@MainActor
struct StoreCacheTests {
    private func temporaryCache() -> (DiskCache, URL) {
        let dir = FileManager.default.temporaryDirectory.appending(path: "EulerCacheTest-\(UUID().uuidString)", directoryHint: .isDirectory)
        return (DiskCache(directory: dir), dir)
    }

    @Test func modelStoreHydratesFromDiskCacheAndCoalescesOverlappingLoads() async throws {
        let (cache, dir) = temporaryCache()
        defer { try? FileManager.default.removeItem(at: dir) }

        var model = Euler_V1_Model()
        model.id = "openrouter:anthropic/claude-sonnet-4"
        model.name = "Claude Sonnet 4"
        model.provider = .openrouter
        model.route = "anthropic/claude-sonnet-4"
        model.configured = true
        model.availability = .available

        let client = FakeModelServiceClient(models: [model])
        client.delay = .milliseconds(40)

        let first = ModelStore(client: client, userID: "user-1", cache: cache)
        #expect(first.models.isEmpty)

        async let loadA: Void = first.load()
        async let loadB: Void = first.load()
        _ = await (loadA, loadB)
        #expect(client.listCalls == 1)
        #expect(first.loaded)
        #expect(first.selectable.map(\.id) == [model.id])

        // Favorites saved through the store persist in the disk cache.
        try await first.setFavorite(model, true)

        // A relaunched store immediately exposes the cached catalog before calling the network.
        let relaunched = ModelStore(client: client, userID: "user-1", cache: cache)
        #expect(!relaunched.loaded)
        #expect(relaunched.selectable.map(\.id) == [model.id])
        #expect(relaunched.model(model.id)?.favorite == true)
    }

    @Test func preferenceStoreHydratesDefaultModelAndAppearanceFromDiskCache() async {
        let (cache, dir) = temporaryCache()
        defer { try? FileManager.default.removeItem(at: dir) }

        var prefs = Euler_V1_UserPreferences()
        prefs.settings.defaultModel = "openrouter:anthropic/claude-sonnet-4"
        prefs.appearance.theme = .dracula

        let client = FakePreferenceServiceClient(preferences: prefs)
        let first = PreferenceStore(client: client, cache: cache)
        await first.load()

        let relaunched = PreferenceStore(client: client, cache: cache)
        #expect(!relaunched.loaded)
        #expect(relaunched.settings.defaultModel == "openrouter:anthropic/claude-sonnet-4")
        #expect(relaunched.appearance.theme == .dracula)
    }
}
