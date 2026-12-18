import AppKit
import SwiftUI
import UniformTypeIdentifiers

public struct HomeView: View {
    @ObservedObject var session: EngineSession
    @State private var urlInput: String = ""
    @State private var discoveredServers: [DiscoveredDevServer] = []
    @State private var recents: [RecentPackage] = []
    @State private var cliStatus: CLILocationStatus = .notInstalled
    @State private var cliFeedback: String?
    @State private var isScanning = false

    private let cliService = CLISetupService()
    private let recentsStore = RecentPackagesStore()

    public init(session: EngineSession) {
        self.session = session
    }

    public var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 24) {
                headerSection
                openURLSection
                if !discoveredServers.isEmpty {
                    discoveredSection
                }
                if !recents.isEmpty {
                    recentsSection
                }
                showcaseSection
                cliSection
            }
            .padding(24)
        }
        .frame(minWidth: 760, minHeight: 540)
        .task {
            refreshAll()
        }
    }

    private var headerSection: some View {
        HStack {
            VStack(alignment: .leading, spacing: 4) {
                Text("ThreeRT")
                    .font(.largeTitle.bold())
                Text("Hardware ray-traced native runtime for three.js")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            Button {
                openLocalPackagePanel()
            } label: {
                Label("Open Local Package...", systemImage: "folder")
            }
            .buttonStyle(.borderedProminent)
        }
    }

    private var openURLSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Connect to Package or Dev Server")
                .font(.headline)
            HStack(spacing: 8) {
                TextField("threert://localhost:8790 or https://...", text: $urlInput)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        connectInputURL()
                    }
                Button("Open") {
                    connectInputURL()
                }
                .disabled(urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                Button {
                    Task { await scanLocalDevServers() }
                } label: {
                    if isScanning {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Scan Local", systemImage: "antenna.radiowaves.left.and.right")
                    }
                }
            }
            if let error = session.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
    }

    private var discoveredSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Active `threert dev` Servers")
                .font(.headline)
            ForEach(discoveredServers) { server in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(server.manifest.name)
                            .font(.subheadline.weight(.semibold))
                        Text(server.nativeURL)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button("Connect") {
                        session.loadURL(server.nativeURL)
                    }
                    .buttonStyle(.borderedProminent)
                }
                .padding(12)
                .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
            }
        }
    }

    private var recentsSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Recent")
                    .font(.headline)
                Spacer()
                Button("Clear") {
                    recentsStore.clear()
                    recents = []
                }
                .buttonStyle(.borderless)
                .font(.caption)
            }
            ForEach(recents) { item in
                HStack {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.title)
                            .font(.subheadline.weight(.medium))
                        Text(item.url)
                            .font(.caption.monospaced())
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer()
                    Button("Open") {
                        session.loadURL(item.url)
                    }
                    .buttonStyle(.bordered)
                }
                .padding(.vertical, 4)
            }
        }
    }

    private var showcaseSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Showcase")
                .font(.headline)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 220), spacing: 12)], spacing: 12) {
                ForEach(ShowcaseEntry.all) { entry in
                    VStack(alignment: .leading, spacing: 6) {
                        Text(entry.title)
                            .font(.subheadline.weight(.semibold))
                        Text(entry.subtitle)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        Button("Launch") {
                            openShowcase(entry)
                        }
                        .buttonStyle(.bordered)
                    }
                    .padding(12)
                    .frame(maxWidth: .infinity, minHeight: 104, alignment: .topLeading)
                    .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                }
            }
        }
    }

    private var cliSection: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("Developer CLI (`threert`)")
                .font(.headline)
            HStack {
                switch cliStatus {
                case let .installed(path):
                    Label("Installed at \(path)", systemImage: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                        .font(.subheadline)
                case .notInstalled:
                    Label("`threert` CLI not detected in PATH", systemImage: "terminal")
                        .foregroundStyle(.secondary)
                        .font(.subheadline)
                }
                Spacer()
                Button("Install threert") {
                    installCLI()
                }
                .buttonStyle(.bordered)
            }
            if let cliFeedback {
                Text(cliFeedback)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
    }

    private func refreshAll() {
        recents = recentsStore.load()
        cliStatus = cliService.detectInstalledCLI()
        Task { await scanLocalDevServers() }
    }

    private func connectInputURL() {
        let trimmed = urlInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        session.loadURL(trimmed)
    }

    private func openLocalPackagePanel() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.allowedContentTypes = [.json, .folder]
        panel.message = "Select a ThreeRT package directory or threert.json manifest"
        if panel.runModal() == .OK, let url = panel.url {
            session.loadURL(url.path)
            recents = recentsStore.load()
        }
    }

    private func openShowcase(_ entry: ShowcaseEntry) {
        let fm = FileManager.default
        let cwd = fm.currentDirectoryPath
        let candidates = [
            (cwd as NSString).appendingPathComponent("out/showcase/\(entry.id)"),
            (cwd as NSString).appendingPathComponent(entry.entryRelativePath),
        ]
        for cand in candidates {
            for fileName in ["threert.json", "files.json"] {
                let manifest = (cand as NSString).appendingPathComponent(fileName)
                if fm.fileExists(atPath: manifest) {
                    session.loadURL(cand)
                    recents = recentsStore.load()
                    return
                }
            }
        }
        cliFeedback = "Pack showcase first: npm run clients:cli -- pack \(entry.entryRelativePath)/\(entry.id).game.ts -o out/showcase/\(entry.id)"
    }

    private func installCLI() {
        guard let source = cliService.findBundledOrWorkspaceCLI() else {
            cliFeedback = CLISetupError.cliSourceNotFound.localizedDescription
            return
        }
        do {
            let result = try cliService.installCLI(sourcePath: source)
            cliStatus = .installed(path: result.installedPath)
            cliFeedback = result.needsPathHint
                ? "Installed to \(result.installedPath). Add \((result.installedPath as NSString).deletingLastPathComponent) to PATH."
                : "Installed to \(result.installedPath)."
        } catch {
            cliFeedback = error.localizedDescription
        }
    }

    private func scanLocalDevServers() async {
        isScanning = true
        defer { isScanning = false }

        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = 0.35
        config.timeoutIntervalForResource = 0.5
        let urlSession = URLSession(configuration: config)

        var found: [DiscoveredDevServer] = []
        for port in 8790...8795 {
            guard let url = URL(string: "http://localhost:\(port)/threert.json") else { continue }
            do {
                let (data, response) = try await urlSession.data(from: url)
                guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
                    continue
                }
                if let manifest = try? JSONDecoder().decode(ThreeRTManifest.self, from: data),
                   manifest.isSupportedSchema {
                    found.append(DiscoveredDevServer(
                        port: port,
                        manifest: manifest,
                        nativeURL: "threert://localhost:\(port)"
                    ))
                }
            } catch {
                continue
            }
        }
        discoveredServers = found
    }
}
