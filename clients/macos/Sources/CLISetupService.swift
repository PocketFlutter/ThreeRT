import Foundation

public enum CLILocationStatus: Equatable, Sendable {
    case installed(path: String)
    case notInstalled
}

public enum CLISetupError: Error, LocalizedError, Equatable {
    case cliSourceNotFound
    case installFailed(String)

    public var errorDescription: String? {
        switch self {
        case .cliSourceNotFound:
            return "Could not locate the ThreeRT CLI entrypoint inside ThreeRT.app or the current workspace."
        case let .installFailed(reason):
            return "Failed to install threert CLI: \(reason)"
        }
    }
}

public struct CLISetupResult: Equatable, Sendable {
    public let installedPath: String
    public let needsPathHint: Bool
}

public final class CLISetupService {
    private let fileManager: FileManager
    private let searchPaths: [String]
    private let homeDirectory: String

    public init(
        fileManager: FileManager = .default,
        searchPaths: [String]? = nil,
        homeDirectory: String = NSHomeDirectory()
    ) {
        self.fileManager = fileManager
        self.homeDirectory = homeDirectory
        self.searchPaths = searchPaths ?? [
            "/usr/local/bin/threert",
            "/opt/homebrew/bin/threert",
            (homeDirectory as NSString).appendingPathComponent(".local/bin/threert"),
        ]
    }

    public func detectInstalledCLI() -> CLILocationStatus {
        for path in searchPaths where fileManager.isExecutableFile(atPath: path) {
            return .installed(path: path)
        }
        return .notInstalled
    }

    public func findBundledOrWorkspaceCLI(
        bundleResourceURL: URL? = Bundle.main.resourceURL,
        workspaceRoot: String? = nil
    ) -> String? {
        if let bundled = bundleResourceURL?.appendingPathComponent("cli/threert").path,
           fileManager.fileExists(atPath: bundled) {
            return bundled
        }

        var candidates: [String] = []
        if let root = workspaceRoot {
            candidates.append((root as NSString).appendingPathComponent("clients/cli/src/cli.ts"))
        }
        let cwd = fileManager.currentDirectoryPath
        candidates.append((cwd as NSString).appendingPathComponent("clients/cli/src/cli.ts"))

        for candidate in candidates where fileManager.fileExists(atPath: candidate) {
            return candidate
        }
        return nil
    }

    public func installCLI(
        sourcePath: String,
        preferredDestinationDir: String? = nil
    ) throws -> CLISetupResult {
        guard fileManager.fileExists(atPath: sourcePath) else {
            throw CLISetupError.cliSourceNotFound
        }

        let targetDirs: [String]
        if let preferred = preferredDestinationDir {
            targetDirs = [preferred]
        } else {
            targetDirs = [
                "/usr/local/bin",
                (homeDirectory as NSString).appendingPathComponent(".local/bin"),
            ]
        }

        var lastFailure = "No writable bin directory found."
        for dir in targetDirs {
            do {
                try fileManager.createDirectory(atPath: dir, withIntermediateDirectories: true)
                let destPath = (dir as NSString).appendingPathComponent("threert")
                if fileManager.fileExists(atPath: destPath) {
                    try fileManager.removeItem(atPath: destPath)
                }

                if sourcePath.hasSuffix(".ts") {
                    let wrapper = """
                    #!/usr/bin/env bash
                    set -euo pipefail
                    exec node "\(sourcePath)" "$@"
                    """
                    try wrapper.write(toFile: destPath, atomically: true, encoding: .utf8)
                    try fileManager.setAttributes([.posixPermissions: 0o755], ofItemAtPath: destPath)
                } else {
                    try fileManager.createSymbolicLink(atPath: destPath, withDestinationPath: sourcePath)
                }

                let envPath = ProcessInfo.processInfo.environment["PATH"] ?? ""
                let pathEntries = envPath.split(separator: ":").map(String.init)
                let needsHint = !pathEntries.contains(dir)
                return CLISetupResult(installedPath: destPath, needsPathHint: needsHint)
            } catch {
                lastFailure = error.localizedDescription
            }
        }

        throw CLISetupError.installFailed(lastFailure)
    }
}
