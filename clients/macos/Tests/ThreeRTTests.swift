import XCTest

final class ThreeRTTests: XCTestCase {
    @MainActor
    func testEngineSessionFFILifecycleAndInitialState() {
        let session = EngineSession()
        XCTAssertFalse(session.isLoaded)
        XCTAssertNil(session.activeURL)
        XCTAssertNil(session.lastError)
        session.orbit(deltaYaw: 0.1, deltaPitch: -0.05)
        session.pan(dx: 4.0, dy: -2.0)
        session.zoom(delta: 12.0)
        session.closeScene()
        XCTAssertFalse(session.isLoaded)
    }

    func testURLParserRejectsEmptyInput() {
        XCTAssertThrowsError(try ThreeRTURLParser.parse("   ")) { err in
            XCTAssertEqual(err as? ThreeRTURLParserError, .empty)
        }
    }

    func testURLParserSupportsSchemes() throws {
        let local = try ThreeRTURLParser.parse("threert://localhost:8790")
        guard case let .remote(rawURL, manifestURL, isSecure) = local else {
            return XCTFail("Expected remote location")
        }
        XCTAssertEqual(rawURL, "threert://localhost:8790")
        XCTAssertEqual(manifestURL.scheme, "http")
        XCTAssertEqual(manifestURL.host, "localhost")
        XCTAssertEqual(manifestURL.port, 8790)
        XCTAssertEqual(manifestURL.path, "/threert.json")
        XCTAssertFalse(isSecure)
        XCTAssertEqual(local.displayTitle, "localhost:8790")

        let secure = try ThreeRTURLParser.parse("threerts://threert.dev/demos/hello/threert.json?v=1")
        guard case let .remote(_, secureManifest, secureFlag) = secure else {
            return XCTFail("Expected secure remote location")
        }
        XCTAssertEqual(secureManifest.scheme, "https")
        XCTAssertEqual(secureManifest.host, "threert.dev")
        XCTAssertEqual(secureManifest.path, "/demos/hello/threert.json")
        XCTAssertTrue(secureFlag)
    }

    func testURLParserSupportsLocalDirectoryAndFileURL() throws {
        let baseDir = FileManager.default.temporaryDirectory.appendingPathComponent("my-package")
        let manifestPath = baseDir.appendingPathComponent("threert.json").path
        let dir = try ThreeRTURLParser.parse(manifestPath)
        XCTAssertEqual(dir, .localDirectory(path: baseDir.path))
        XCTAssertEqual(dir.displayTitle, "my-package")

        let fileURL = try ThreeRTURLParser.parse(baseDir.absoluteString)
        XCTAssertEqual(fileURL, .localDirectory(path: baseDir.path))
    }

    func testManifestAndEngineSnapshotDecoding() throws {
        let manifestJSON = """
        {
          "schema": "threert/1",
          "name": "hello-world",
          "version": "0.1.0",
          "entry": "game.js",
          "assets": [
            { "path": "assets/cube.glb", "bytes": 1024 }
          ],
          "eventsPath": "/__threert/events"
        }
        """
        let manifest = try JSONDecoder().decode(ThreeRTManifest.self, from: Data(manifestJSON.utf8))
        XCTAssertTrue(manifest.isSupportedSchema)
        XCTAssertEqual(manifest.name, "hello-world")
        XCTAssertEqual(manifest.assets?.count, 1)

        let stateJSON = """
        {
          "loaded": true,
          "url": "threert://localhost:8790",
          "width": 1280,
          "height": 720,
          "scaleFactor": 2.0,
          "spp": 4,
          "pointer": "orbit",
          "meta": { "fps": 60.0, "gpuMs": 6.4, "renderScale": 1.0 }
        }
        """
        let snap = try JSONDecoder().decode(EngineStateSnapshot.self, from: Data(stateJSON.utf8))
        XCTAssertTrue(snap.loaded)
        XCTAssertEqual(snap.width, 1280)
        XCTAssertEqual(snap.spp, 4)
        XCTAssertEqual(snap.meta?.fps, 60.0)
    }

    func testHUDStateVisibility() throws {
        let hudJSON = """
        {
          "items": [
            { "id": "score", "label": "Score", "value": "42", "kind": "counter" }
          ],
          "message": { "title": "Ready", "body": "Click a coin" }
        }
        """
        let hud = try JSONDecoder().decode(HUDState.self, from: Data(hudJSON.utf8))
        XCTAssertTrue(hud.hasVisibleContent)
        XCTAssertEqual(hud.items?.first?.value, "42")

        let emptyHud = HUDState(items: [], message: nil)
        XCTAssertFalse(emptyHud.hasVisibleContent)
    }

    func testRecentPackagesStoreDeduplicatesAndCaps() {
        let suiteName = "dev.threert.tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = RecentPackagesStore(defaults: defaults, maxItems: 2)
        store.record(url: "threert://localhost:8790", title: "Local 1")
        store.record(url: "threert://localhost:8791", title: "Local 2")
        store.record(url: "threert://localhost:8790", title: "Local 1 Updated")

        let loaded = store.load()
        XCTAssertEqual(loaded.count, 2)
        XCTAssertEqual(loaded[0].url, "threert://localhost:8790")
        XCTAssertEqual(loaded[0].title, "Local 1 Updated")

        store.record(url: "threert://localhost:8792", title: "Local 3")
        XCTAssertEqual(store.load().count, 2)
        XCTAssertEqual(store.load().map(\.url), [
            "threert://localhost:8792",
            "threert://localhost:8790",
        ])
    }

    func testCLISetupServiceDetectsAndInstallsWrapper() throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("threert-cli-test-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let srcCLI = tmpDir.appendingPathComponent("cli.ts")
        try "export {};\n".write(to: srcCLI, atomically: true, encoding: .utf8)

        let binDir = tmpDir.appendingPathComponent("bin")
        let installedPath = binDir.appendingPathComponent("threert").path
        let service = CLISetupService(searchPaths: [installedPath], homeDirectory: tmpDir.path)

        XCTAssertEqual(service.detectInstalledCLI(), .notInstalled)

        let result = try service.installCLI(sourcePath: srcCLI.path, preferredDestinationDir: binDir.path)
        XCTAssertEqual(result.installedPath, installedPath)
        XCTAssertEqual(service.detectInstalledCLI(), .installed(path: installedPath))
    }
}
