import SwiftUI

public struct HomeView: View {
    @ObservedObject var session: EngineSession
    @State private var urlInput: String = ""
    @State private var discoveredServers: [DiscoveredDevServer] = []
    @State private var recents: [RecentPackage] = []
    @State private var isScanning = false
    @State private var showingQRScanner = false
    @State private var showcaseFeedback: String?

    private let recentsStore = RecentPackagesStore()

    public init(session: EngineSession) {
        self.session = session
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    openURLSection
                    if !discoveredServers.isEmpty {
                        discoveredSection
                    }
                    if !recents.isEmpty {
                        recentsSection
                    }
                    showcaseSection
                }
                .padding(16)
            }
            .navigationTitle("ThreeRT")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        showingQRScanner = true
                    } label: {
                        Label("Scan QR", systemImage: "qrcode.viewfinder")
                    }
                }
            }
            .sheet(isPresented: $showingQRScanner) {
                QRScannerView { scannedURL in
                    urlInput = scannedURL
                    session.loadURL(scannedURL)
                    recents = recentsStore.load()
                }
            }
            .task {
                recents = recentsStore.load()
                await scanLocalDevServers()
            }
        }
    }

    private var openURLSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Connect to Package or Dev Server")
                .font(.headline)

            HStack(spacing: 8) {
                TextField("threert://localhost:8790 or https://...", text: $urlInput)
                    .textFieldStyle(.roundedBorder)
                    .keyboardType(.URL)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .onSubmit {
                        connectInputURL()
                    }
                Button("Open") {
                    connectInputURL()
                }
                .buttonStyle(.borderedProminent)
                .disabled(urlInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }

            HStack(spacing: 12) {
                Button {
                    showingQRScanner = true
                } label: {
                    Label("Scan threert dev QR", systemImage: "qrcode.viewfinder")
                }
                .buttonStyle(.bordered)

                Button {
                    Task { await scanLocalDevServers() }
                } label: {
                    if isScanning {
                        ProgressView().controlSize(.small)
                    } else {
                        Label("Scan Local", systemImage: "antenna.radiowaves.left.and.right")
                    }
                }
                .buttonStyle(.bordered)
            }

            if let error = session.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .padding(14)
        .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 12))
    }

    private var discoveredSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("Active threert dev Servers")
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
                        recents = recentsStore.load()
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
                        recents = recentsStore.load()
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
            if let showcaseFeedback {
                Text(showcaseFeedback)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 160), spacing: 12)], spacing: 12) {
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
                    .frame(maxWidth: .infinity, minHeight: 112, alignment: .topLeading)
                    .background(Color.secondary.opacity(0.08), in: RoundedRectangle(cornerRadius: 10))
                }
            }
        }
    }

    private func connectInputURL() {
        let trimmed = urlInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        session.loadURL(trimmed)
        recents = recentsStore.load()
    }

    private func openShowcase(_ entry: ShowcaseEntry) {
        if let bundled = Bundle.main.url(forResource: entry.id, withExtension: nil, subdirectory: "showcase") {
            session.loadURL(bundled.path)
            recents = recentsStore.load()
            return
        }
        let remoteURL = "threerts://threert.dev/showcase/\(entry.id)"
        showcaseFeedback = "Opening \(entry.title) (\(remoteURL))..."
        session.loadURL(remoteURL)
        recents = recentsStore.load()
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
