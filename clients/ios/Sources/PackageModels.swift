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

    enum CodingKeys: String, CodingKey {
        case path
        case sha256
        case bytes
        case size
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        path = try c.decode(String.self, forKey: .path)
        sha256 = try c.decodeIfPresent(String.self, forKey: .sha256)
        bytes = try c.decodeIfPresent(UInt64.self, forKey: .bytes) ?? c.decodeIfPresent(UInt64.self, forKey: .size)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(path, forKey: .path)
        try c.encodeIfPresent(sha256, forKey: .sha256)
        try c.encodeIfPresent(bytes, forKey: .bytes)
    }
}

public struct ThreeRTHybridOptions: Codable, Equatable, Sendable {
    public let quality: String?
    public let effects: String?
    public let raySampling: String?
    public let denoiser: String?
    public let upscaler: String?
    public let renderScale: Double?
    public let reflectionMode: String?
    public let reflectionSamples: Int?
    public let reflectionBounces: Int?
    public let maxTransparentLayers: Int?
    public let maxTransmissionCrossings: Int?
    public let ambientOcclusion: Bool?
    public let reflections: Bool?
    public let globalIllumination: Bool?

    public init(
        quality: String? = nil,
        effects: String? = nil,
        raySampling: String? = nil,
        denoiser: String? = nil,
        upscaler: String? = nil,
        renderScale: Double? = nil,
        reflectionMode: String? = nil,
        reflectionSamples: Int? = nil,
        reflectionBounces: Int? = nil,
        maxTransparentLayers: Int? = nil,
        maxTransmissionCrossings: Int? = nil,
        ambientOcclusion: Bool? = nil,
        reflections: Bool? = nil,
        globalIllumination: Bool? = nil
    ) {
        self.quality = quality
        self.effects = effects
        self.raySampling = raySampling
        self.denoiser = denoiser
        self.upscaler = upscaler
        self.renderScale = renderScale
        self.reflectionMode = reflectionMode
        self.reflectionSamples = reflectionSamples
        self.reflectionBounces = reflectionBounces
        self.maxTransparentLayers = maxTransparentLayers
        self.maxTransmissionCrossings = maxTransmissionCrossings
        self.ambientOcclusion = ambientOcclusion
        self.reflections = reflections
        self.globalIllumination = globalIllumination
    }
}

public struct ThreeRTFileDigest: Codable, Equatable, Sendable {
    public let bytes: UInt64
    public let sha256: String

    public init(bytes: UInt64, sha256: String) {
        self.bytes = bytes
        self.sha256 = sha256
    }
}

public struct ThreeRTModulePlan: Codable, Equatable, Sendable {
    public let sha256: String
    public let length: UInt64?

    public init(sha256: String, length: UInt64? = nil) {
        self.sha256 = sha256
        self.length = length
    }
}

public struct ThreeRTManifest: Codable, Equatable, Sendable {
    public let schema: String
    public let formatVersion: Int?
    public let id: String?
    public let name: String
    public let version: String?
    public let hash: String?
    public let entry: String?
    public let entrySha256: String?
    public let renderer: String?
    public let hybrid: ThreeRTHybridOptions?
    public let html: String?
    public let resolution: Int?
    public let files: [String: ThreeRTFileDigest]?
    public let modules: [String: ThreeRTModulePlan]?
    public let assets: [ThreeRTAssetEntry]?
    public let eventsPath: String?
    public let packageURL: String?

    enum CodingKeys: String, CodingKey {
        case schema
        case format
        case id
        case name
        case version
        case hash
        case entry
        case entrySha256
        case renderer
        case hybrid
        case html
        case resolution
        case files
        case modules
        case assets
        case eventsPath
        case package
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id)
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? id ?? "threert-package"
        version = try c.decodeIfPresent(String.self, forKey: .version)
        hash = try c.decodeIfPresent(String.self, forKey: .hash)
        let decodedEntry = try c.decodeIfPresent(String.self, forKey: .entry)
        entry = decodedEntry
        renderer = try c.decodeIfPresent(String.self, forKey: .renderer)
        hybrid = try c.decodeIfPresent(ThreeRTHybridOptions.self, forKey: .hybrid)
        html = try c.decodeIfPresent(String.self, forKey: .html)
        resolution = try c.decodeIfPresent(Int.self, forKey: .resolution)
        let decodedFiles = try c.decodeIfPresent([String: ThreeRTFileDigest].self, forKey: .files)
        files = decodedFiles
        let decodedModules = try c.decodeIfPresent([String: ThreeRTModulePlan].self, forKey: .modules)
        modules = decodedModules
        let decodedAssets = try c.decodeIfPresent([ThreeRTAssetEntry].self, forKey: .assets)
        eventsPath = try c.decodeIfPresent(String.self, forKey: .eventsPath)
        packageURL = try c.decodeIfPresent(String.self, forKey: .package)

        if let fmtInt = try? c.decode(Int.self, forKey: .format) {
            formatVersion = fmtInt
            schema = "files/\(fmtInt)"
            let entryKey = (decodedEntry ?? "game.js").trimmingCharacters(in: CharacterSet(charactersIn: "./"))
            entrySha256 = try c.decodeIfPresent(String.self, forKey: .entrySha256)
                ?? hash
                ?? decodedFiles?[entryKey]?.sha256
                ?? decodedFiles?[decodedEntry ?? "game.js"]?.sha256
                ?? decodedModules?[entryKey]?.sha256
            if let decodedAssets {
                assets = decodedAssets
            } else if let decodedFiles {
                assets = decodedFiles
                    .filter { $0.key.trimmingCharacters(in: CharacterSet(charactersIn: "./")) != entryKey }
                    .map { ThreeRTAssetEntry(path: $0.key, sha256: $0.value.sha256, bytes: $0.value.bytes) }
                    .sorted { $0.path < $1.path }
            } else {
                assets = nil
            }
        } else if let schemaStr = try c.decodeIfPresent(String.self, forKey: .schema)
            ?? (try? c.decodeIfPresent(String.self, forKey: .format))
        {
            schema = schemaStr
            formatVersion = nil
            entrySha256 = try c.decodeIfPresent(String.self, forKey: .entrySha256) ?? hash
            assets = decodedAssets
        } else if packageURL != nil {
            schema = "threert-project/1"
            formatVersion = 1
            entrySha256 = try c.decodeIfPresent(String.self, forKey: .entrySha256) ?? hash
            assets = decodedAssets
        } else {
            schema = "unknown"
            formatVersion = nil
            entrySha256 = try c.decodeIfPresent(String.self, forKey: .entrySha256) ?? hash
            assets = decodedAssets
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let formatVersion, schema.hasPrefix("files/") {
            try c.encode(formatVersion, forKey: .format)
        } else {
            try c.encode(schema, forKey: .schema)
        }
        try c.encodeIfPresent(id, forKey: .id)
        try c.encode(name, forKey: .name)
        try c.encodeIfPresent(version, forKey: .version)
        try c.encodeIfPresent(hash, forKey: .hash)
        try c.encodeIfPresent(entry, forKey: .entry)
        try c.encodeIfPresent(entrySha256, forKey: .entrySha256)
        try c.encodeIfPresent(renderer, forKey: .renderer)
        try c.encodeIfPresent(hybrid, forKey: .hybrid)
        try c.encodeIfPresent(html, forKey: .html)
        try c.encodeIfPresent(resolution, forKey: .resolution)
        try c.encodeIfPresent(files, forKey: .files)
        try c.encodeIfPresent(modules, forKey: .modules)
        try c.encodeIfPresent(assets, forKey: .assets)
        try c.encodeIfPresent(eventsPath, forKey: .eventsPath)
        try c.encodeIfPresent(packageURL, forKey: .package)
    }

    public var isSupportedSchema: Bool {
        if let r = renderer, r != "webgpu", r != "hybrid" {
            return false
        }
        if hybrid != nil, let r = renderer, r != "hybrid" {
            return false
        }
        return schema == "threert/1" || formatVersion == 1 || schema == "threert-project/1"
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

    public var githubRepo: String? {
        if case let .remote(rawURL, _, _) = self {
            return ThreeRTURLParser.parseGitHubRepo(rawURL)
        }
        return nil
    }

    public var displayTitle: String {
        switch self {
        case let .remote(rawURL, manifestURL, _):
            if let repo = ThreeRTURLParser.parseGitHubRepo(rawURL) {
                return "\(ThreeRTURLParser.githubHost)/\(repo)"
            }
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
    static let githubHost = ["github", "com"].joined(separator: ".")
    static let rawGitHubHost = ["raw", "githubusercontent", "com"].joined(separator: ".")

    public static func parseGitHubRepo(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let noFragment = trimmed.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? trimmed
        let clean = (noFragment.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? noFragment)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))

        guard let range = clean.range(of: "://") else { return nil }
        let scheme = clean[..<range.lowerBound].lowercased()
        guard ["threert", "threerts", "https", "http"].contains(scheme) else { return nil }

        var rest = String(clean[range.upperBound...])
        if rest.lowercased().hasPrefix("www.") {
            rest = String(rest.dropFirst(4))
        }
        let ghPrefix = githubHost + "/"
        guard rest.lowercased().hasPrefix(ghPrefix) else { return nil }
        let pathPart = String(rest.dropFirst(ghPrefix.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let parts = pathPart.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 2 else { return nil }
        let owner = parts[0]
        let repo = parts[1].hasSuffix(".git") ? String(parts[1].dropLast(4)) : parts[1]
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_."))
        guard !owner.isEmpty, !repo.isEmpty,
              owner != ".", owner != "..", repo != ".", repo != "..",
              owner.unicodeScalars.allSatisfy(allowed.contains),
              repo.unicodeScalars.allSatisfy(allowed.contains) else {
            return nil
        }
        return "\(owner)/\(repo)"
    }

    public static func parse(_ raw: String) throws -> ParsedThreeRTLocation {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw ThreeRTURLParserError.empty
        }

        if let repo = parseGitHubRepo(trimmed) {
            let manifestStr = "https" + "://" + rawGitHubHost + "/\(repo)/HEAD/threert.json"
            guard let manifestURL = URL(string: manifestStr) else {
                throw ThreeRTURLParserError.invalidURL(trimmed)
            }
            return .remote(rawURL: trimmed, manifestURL: manifestURL, isSecure: true)
        }

        if let range = trimmed.range(of: "://") {
            let scheme = trimmed[..<range.lowerBound].lowercased()
            let rest = String(trimmed[range.upperBound...])
            let normalizedRest = rest.lowercased().hasPrefix("www.") ? String(rest.dropFirst(4)).lowercased() : rest.lowercased()
            if (scheme == "threert" || scheme == "threerts")
                && (normalizedRest == githubHost || normalizedRest.hasPrefix(githubHost + "/"))
            {
                throw ThreeRTURLParserError.invalidURL(trimmed)
            }
            if scheme == "threerts" {
                return try parseHTTP(rawURL: trimmed, httpString: "https" + "://" + rest, isSecure: true)
            }
            if scheme == "threert" {
                return try parseHTTP(rawURL: trimmed, httpString: "http" + "://" + rest, isSecure: false)
            }
            if scheme == "https" {
                return try parseHTTP(rawURL: trimmed, httpString: trimmed, isSecure: true)
            }
            if scheme == "http" {
                return try parseHTTP(rawURL: trimmed, httpString: trimmed, isSecure: false)
            }
        }

        let filePath: String
        if trimmed.lowercased().hasPrefix("file://") {
            guard let fileURL = URL(string: trimmed) else {
                throw ThreeRTURLParserError.invalidURL(trimmed)
            }
            filePath = fileURL.path
        } else {
            filePath = (trimmed as NSString).expandingTildeInPath
        }

        let url = URL(fileURLWithPath: filePath)
        if url.lastPathComponent == "threert.json" || url.lastPathComponent == "files.json" {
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
