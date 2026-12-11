import Foundation

public struct ThreeRTAssetEntry: Codable, Equatable, Sendable {
    public let path: String
    public let sha256: String?
    public let bytes: UInt64?

    public init(path: String, sha256: String? = nil, bytes: UInt64? = nil) {
        self.path = path
        self.sha256 = sha256
        self.bytes = bytes
    }
}

public struct ThreeRTManifest: Codable, Equatable, Sendable {
    public let schema: String
    public let name: String
    public let version: String?
    public let hash: String?
    public let entry: String?
    public let entrySha256: String?
    public let assets: [ThreeRTAssetEntry]?
    public let eventsPath: String?

    public var isSupportedSchema: Bool {
        schema == "threert/1"
    }
}

public struct HUDItem: Codable, Equatable, Identifiable, Sendable {
    public let id: String?
    public let label: String?
    public let value: String?
    public let kind: String?

    public var stableId: String {
        id ?? "\(label ?? "item")-\(value ?? "")"
    }
}

public struct HUDMessage: Codable, Equatable, Sendable {
    public let title: String?
    public let body: String?
}

public struct HUDState: Codable, Equatable, Sendable {
    public let items: [HUDItem]?
    public let message: HUDMessage?

    public var hasVisibleContent: Bool {
        let hasItems = !(items ?? []).isEmpty
        let hasMessage = !(message?.title ?? "").isEmpty || !(message?.body ?? "").isEmpty
        return hasItems || hasMessage
    }
}

public struct EngineMeta: Codable, Equatable, Sendable {
    public let fps: Double?
    public let gpuMs: Double?
    public let renderScale: Double?
}

public struct EngineStateSnapshot: Codable, Equatable, Sendable {
    public let loaded: Bool
    public let url: String?
    public let width: UInt32
    public let height: UInt32
    public let scaleFactor: Double?
    public let spp: UInt32?
    public let pointer: String?
    public let meta: EngineMeta?
}

public enum ParsedThreeRTLocation: Equatable, Sendable {
    case remote(rawURL: String, manifestURL: URL, isSecure: Bool)
    case localDirectory(path: String)

    public var displayTitle: String {
        switch self {
        case let .remote(rawURL, manifestURL, _):
            if let host = manifestURL.host {
                if let port = manifestURL.port {
                    return "\(host):\(port)"
                }
                return host
            }
            return rawURL
        case let .localDirectory(path):
            let name = URL(fileURLWithPath: path).lastPathComponent
            return name.isEmpty ? path : name
        }
    }

    public var normalizedLoadString: String {
        switch self {
        case let .remote(rawURL, _, _):
            return rawURL
        case let .localDirectory(path):
            return path
        }
    }
}

public enum ThreeRTURLParserError: Error, LocalizedError, Equatable {
    case empty
    case invalidURL(String)

    public var errorDescription: String? {
        switch self {
        case .empty:
            return "Package URL or path cannot be empty."
        case let .invalidURL(raw):
            return "Invalid ThreeRT URL or path: \(raw)"
        }
    }
}

public enum ThreeRTURLParser {
    public static func parse(_ raw: String) throws -> ParsedThreeRTLocation {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ThreeRTURLParserError.empty
        }

        if trimmed.hasPrefix("threerts://") {
            let httpString = "https://" + trimmed.dropFirst("threerts://".count)
            return try parseHTTP(rawURL: trimmed, httpString: httpString, isSecure: true)
        }
        if trimmed.hasPrefix("threert://") {
            let httpString = "http://" + trimmed.dropFirst("threert://".count)
            return try parseHTTP(rawURL: trimmed, httpString: httpString, isSecure: false)
        }
        if trimmed.hasPrefix("https://") {
            return try parseHTTP(rawURL: trimmed, httpString: trimmed, isSecure: true)
        }
        if trimmed.hasPrefix("http://") {
            return try parseHTTP(rawURL: trimmed, httpString: trimmed, isSecure: false)
        }

        let filePath: String
        if trimmed.hasPrefix("file://") {
            guard let fileURL = URL(string: trimmed) else {
                throw ThreeRTURLParserError.invalidURL(trimmed)
            }
            filePath = fileURL.path
        } else {
            filePath = (trimmed as NSString).expandingTildeInPath
        }

        let url = URL(fileURLWithPath: filePath)
        if url.lastPathComponent == "threert.json" {
            return .localDirectory(path: url.deletingLastPathComponent().path)
        }
        return .localDirectory(path: url.path)
    }

    private static func parseHTTP(rawURL: String, httpString: String, isSecure: Bool) throws -> ParsedThreeRTLocation {
        let stripped = httpString
            .split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? httpString
        let clean = stripped
            .split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? stripped

        guard let baseURL = URL(string: clean), baseURL.host != nil else {
            throw ThreeRTURLParserError.invalidURL(rawURL)
        }

        let manifestURL: URL
        if clean.hasSuffix(".json") {
            manifestURL = baseURL
        } else {
            let trimmedBase = clean.hasSuffix("/") ? String(clean.dropLast()) : clean
            guard let built = URL(string: "\(trimmedBase)/threert.json") else {
                throw ThreeRTURLParserError.invalidURL(rawURL)
            }
            manifestURL = built
        }

        return .remote(rawURL: rawURL, manifestURL: manifestURL, isSecure: isSecure)
    }
}

public struct ShowcaseEntry: Identifiable, Equatable, Sendable {
    public let id: String
    public let title: String
    public let subtitle: String
    public let entryRelativePath: String

    public static let all: [ShowcaseEntry] = [
        ShowcaseEntry(
            id: "daylight-home",
            title: "Daylight Home",
            subtitle: "Sunlit interior path tracing & global illumination",
            entryRelativePath: "showcase/daylight-home"
        ),
        ShowcaseEntry(
            id: "jewellery",
            title: "Jewellery",
            subtitle: "Refractive dispersion & studio highlights",
            entryRelativePath: "showcase/jewellery"
        ),
        ShowcaseEntry(
            id: "colour-lab",
            title: "Colour Lab",
            subtitle: "PBR albedo, roughness & emissive calibration",
            entryRelativePath: "showcase/colour-lab"
        ),
        ShowcaseEntry(
            id: "museum",
            title: "Museum",
            subtitle: "Architectural gallery lighting & bounce",
            entryRelativePath: "showcase/museum"
        ),
        ShowcaseEntry(
            id: "moon-phases",
            title: "Moon Phases",
            subtitle: "Interactive orbital lighting & HUD controls",
            entryRelativePath: "showcase/moon-phases"
        ),
        ShowcaseEntry(
            id: "refraction",
            title: "Refraction",
            subtitle: "Dielectric glass & caustics study",
            entryRelativePath: "showcase/refraction"
        ),
    ]
}

public struct RecentPackage: Codable, Equatable, Identifiable, Sendable {
    public let url: String
    public let title: String
    public let lastOpened: Date

    public var id: String { url }

    public init(url: String, title: String, lastOpened: Date = Date()) {
        self.url = url
        self.title = title
        self.lastOpened = lastOpened
    }
}

public final class RecentPackagesStore {
    private let defaults: UserDefaults
    private let storageKey: String
    private let maxItems: Int

    public init(
        defaults: UserDefaults = .standard,
        storageKey: String = "dev.threert.ios.recentPackages",
        maxItems: Int = 12
    ) {
        self.defaults = defaults
        self.storageKey = storageKey
        self.maxItems = maxItems
    }

    public func load() -> [RecentPackage] {
        guard let data = defaults.data(forKey: storageKey),
              let items = try? JSONDecoder().decode([RecentPackage].self, from: data) else {
            return []
        }
        return items
    }

    public func record(url: String, title: String, date: Date = Date()) {
        var items = load().filter { $0.url != url }
        items.insert(RecentPackage(url: url, title: title, lastOpened: date), at: 0)
        if items.count > maxItems {
            items = Array(items.prefix(maxItems))
        }
        save(items)
    }

    public func remove(url: String) {
        let items = load().filter { $0.url != url }
        save(items)
    }

    public func clear() {
        defaults.removeObject(forKey: storageKey)
    }

    private func save(_ items: [RecentPackage]) {
        if let data = try? JSONEncoder().encode(items) {
            defaults.set(data, forKey: storageKey)
        }
    }
}

public struct DiscoveredDevServer: Identifiable, Equatable, Sendable {
    public let port: Int
    public let manifest: ThreeRTManifest
    public let nativeURL: String

    public var id: String { nativeURL }
}
