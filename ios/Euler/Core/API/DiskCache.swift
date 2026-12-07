import CryptoKit
import Foundation
import SwiftProtobuf

/// Per-identity protobuf cache in the system Caches directory, so cold launch
/// can hydrate the last model list and preferences before the network answers.
nonisolated struct DiskCache: Sendable {
    private let directory: URL

    init(directory: URL) {
        self.directory = directory
    }

    init?(identity: Identity) {
        guard let root = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
            return nil
        }
        let key = "\(identity.serverURL.absoluteString)\n\(identity.userID.lowercased())"
        let digest = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        directory = root.appending(path: "Euler", directoryHint: .isDirectory)
            .appending(path: digest, directoryHint: .isDirectory)
    }

    func load<M: Message>(_ type: M.Type, named name: String) -> M? {
        guard let data = try? Data(contentsOf: fileURL(named: name)) else { return nil }
        return try? M(serializedBytes: data)
    }

    func save<M: Message>(_ message: M, named name: String) {
        guard let data = try? message.serializedData() else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? data.write(to: fileURL(named: name), options: .atomic)
    }

    private func fileURL(named name: String) -> URL {
        directory.appending(path: "\(name).pb")
    }
}
