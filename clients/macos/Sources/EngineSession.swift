import Foundation
import QuartzCore
import ThreeRTClientFFI

@MainActor
public final class EngineSession: ObservableObject {
    @Published public private(set) var isLoaded = false
    @Published public private(set) var activeTitle: String = "ThreeRT"
    @Published public private(set) var activeURL: String?
    @Published public private(set) var lastError: String?
    @Published public private(set) var hudState: HUDState?
    @Published public private(set) var stateSnapshot: EngineStateSnapshot?
    @Published public var isHudVisible = true

    private var client: OpaquePointer?
    private var frameTimer: DispatchSourceTimer?
    private var lastFrameTime: CFTimeInterval = CACurrentMediaTime()
    private var statePollCounter = 0
    private let recentsStore: RecentPackagesStore

    public init(recentsStore: RecentPackagesStore = RecentPackagesStore()) {
        self.recentsStore = recentsStore
        self.client = threert_client_create()
    }

    deinit {
        frameTimer?.cancel()
        frameTimer = nil
        if let client {
            threert_client_destroy(client)
        }
    }

    public func attachMetalLayer(
        _ layer: CAMetalLayer,
        width: UInt32,
        height: UInt32,
        scaleFactor: Float
    ) {
        guard let client else { return }
        let layerPtr = Unmanaged.passUnretained(layer).toOpaque()
        let ok = threert_client_attach_metal_layer(
            client,
            layerPtr,
            max(1, width),
            max(1, height),
            max(1.0, scaleFactor)
        )
        if !ok {
            captureLastError()
        }
    }

    public func resize(width: UInt32, height: UInt32, scaleFactor: Float) {
        guard let client else { return }
        let ok = threert_client_resize(
            client,
            max(1, width),
            max(1, height),
            max(1.0, scaleFactor)
        )
        if !ok {
            captureLastError()
        }
    }

    public func loadURL(_ rawURL: String) {
        guard let client else { return }
        lastError = nil

        let parsedTitle: String
        let loadTarget: String
        do {
            let parsed = try ThreeRTURLParser.parse(rawURL)
            parsedTitle = parsed.displayTitle
            loadTarget = parsed.normalizedLoadString
        } catch {
            lastError = error.localizedDescription
            return
        }

        let ok = loadTarget.withCString { cStr in
            threert_client_load_url(client, cStr)
        }
        if ok {
            isLoaded = true
            activeURL = rawURL
            activeTitle = parsedTitle
            hudState = nil
            recentsStore.record(url: rawURL, title: parsedTitle)
            refreshStateSnapshot()
            startFrameLoop()
        } else {
            captureLastError()
        }
    }

    public func loadBundle(js: String, assetRoot: String, title: String = "Local Bundle") {
        guard let client else { return }
        lastError = nil
        let ok = js.withCString { jsPtr in
            assetRoot.withCString { rootPtr in
                threert_client_load_bundle(client, jsPtr, rootPtr)
            }
        }
        if ok {
            isLoaded = true
            activeURL = assetRoot
            activeTitle = title
            hudState = nil
            refreshStateSnapshot()
            startFrameLoop()
        } else {
            captureLastError()
        }
    }

    public func reloadCurrent() {
        guard let activeURL else { return }
        loadURL(activeURL)
    }

    public func closeScene() {
        stopFrameLoop()
        isLoaded = false
        activeURL = nil
        activeTitle = "ThreeRT"
        hudState = nil
        stateSnapshot = nil
        lastError = nil
    }

    public func orbit(deltaYaw: Float, deltaPitch: Float) {
        guard let client, isLoaded else { return }
        threert_client_orbit(client, deltaYaw, deltaPitch)
    }

    public func pan(dx: Float, dy: Float) {
        guard let client, isLoaded else { return }
        threert_client_pan(client, dx, dy)
    }

    public func zoom(delta: Float) {
        guard let client, isLoaded else { return }
        threert_client_zoom(client, delta)
    }

    public func flyInput(forward: Float, right: Float, up: Float, dt: Float) {
        guard let client, isLoaded else { return }
        threert_client_fly_input(client, forward, right, up, dt)
    }

    public func tapOrClick(normU: Float, normV: Float) {
        guard let client, isLoaded else { return }
        if !threert_client_tap_or_click(client, normU, normV) {
            captureLastError()
        }
    }

    public func sendKey(_ key: String, pressed: Bool) {
        guard let client, isLoaded else { return }
        key.withCString { ptr in
            threert_client_send_key(client, ptr, pressed)
        }
    }

    public func resetCamera() {
        sendKey("R", pressed: true)
        sendKey("R", pressed: false)
    }

    public func sendEvent(_ eventName: String, payloadJSON: String = "{}") {
        guard let client, isLoaded else { return }
        let ok = eventName.withCString { evPtr in
            payloadJSON.withCString { payloadPtr in
                threert_client_send_event(client, evPtr, payloadPtr)
            }
        }
        if !ok {
            captureLastError()
        }
    }

    public func clearError() {
        lastError = nil
    }

    private func startFrameLoop() {
        guard frameTimer == nil else { return }
        lastFrameTime = CACurrentMediaTime()
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now(), repeating: .milliseconds(16), leeway: .milliseconds(2))
        timer.setEventHandler { [weak self] in
            self?.tickFrame()
        }
        timer.resume()
        frameTimer = timer
    }

    private func stopFrameLoop() {
        frameTimer?.cancel()
        frameTimer = nil
    }

    private func tickFrame() {
        guard let client, isLoaded else { return }
        let now = CACurrentMediaTime()
        let dt = Float(min(max(now - lastFrameTime, 1.0 / 240.0), 0.1))
        lastFrameTime = now

        if !threert_client_step_frame(client, dt) {
            captureLastError()
            return
        }

        if let hudPtr = threert_client_poll_hud_json(client) {
            let json = String(cString: hudPtr)
            threert_client_string_free(hudPtr)
            if let data = json.data(using: .utf8),
               let decoded = try? JSONDecoder().decode(HUDState.self, from: data) {
                hudState = decoded.hasVisibleContent ? decoded : nil
            }
        }

        statePollCounter += 1
        if statePollCounter >= 15 {
            statePollCounter = 0
            refreshStateSnapshot()
        }
    }

    private func refreshStateSnapshot() {
        guard let client else { return }
        guard let statePtr = threert_client_state_json(client) else { return }
        let json = String(cString: statePtr)
        threert_client_string_free(statePtr)
        if let data = json.data(using: .utf8),
           let decoded = try? JSONDecoder().decode(EngineStateSnapshot.self, from: data) {
            stateSnapshot = decoded
        }
    }

    private func captureLastError() {
        guard let client, let errPtr = threert_client_last_error(client) else { return }
        lastError = String(cString: errPtr)
    }
}
