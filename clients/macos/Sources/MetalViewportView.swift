import AppKit
import QuartzCore
import SwiftUI

public struct MetalViewportView: NSViewRepresentable {
    @ObservedObject var session: EngineSession

    public init(session: EngineSession) {
        self.session = session
    }

    public func makeNSView(context: Context) -> MetalHostNSView {
        let view = MetalHostNSView(session: session)
        return view
    }

    public func updateNSView(_ nsView: MetalHostNSView, context: Context) {
        nsView.session = session
    }
}

public final class MetalHostNSView: NSView {
    weak var session: EngineSession?

    private var didAttachLayer = false
    private var dragOrigin: NSPoint?
    private var lastDragPoint: NSPoint?
    private var totalDragDistance: CGFloat = 0
    private var activeKeys: Set<String> = []
    private var flyTimer: Timer?

    init(session: EngineSession) {
        self.session = session
        super.init(frame: .zero)
        wantsLayer = true
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        flyTimer?.invalidate()
    }

    public override func makeBackingLayer() -> CALayer {
        let metalLayer = CAMetalLayer()
        metalLayer.contentsScale = window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0
        metalLayer.framebufferOnly = true
        return metalLayer
    }

    public override var acceptsFirstResponder: Bool {
        true
    }

    public override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        guard let window else { return }
        window.makeFirstResponder(self)
        attachOrResizeLayer()
    }

    public override func viewDidChangeBackingProperties() {
        super.viewDidChangeBackingProperties()
        attachOrResizeLayer()
    }

    public override func layout() {
        super.layout()
        attachOrResizeLayer()
    }

    private func attachOrResizeLayer() {
        guard let metalLayer = layer as? CAMetalLayer else { return }
        let scale = Float(window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0)
        metalLayer.contentsScale = CGFloat(scale)

        let widthPx = UInt32(max(1, Int((bounds.width * CGFloat(scale)).rounded())))
        let heightPx = UInt32(max(1, Int((bounds.height * CGFloat(scale)).rounded())))
        metalLayer.drawableSize = CGSize(width: CGFloat(widthPx), height: CGFloat(heightPx))

        Task { @MainActor [weak self] in
            guard let self, let session = self.session else { return }
            if !self.didAttachLayer {
                self.didAttachLayer = true
                session.attachMetalLayer(metalLayer, width: widthPx, height: heightPx, scaleFactor: scale)
            } else {
                session.resize(width: widthPx, height: heightPx, scaleFactor: scale)
            }
        }
    }

    // MARK: - Pointer & Gestures

    public override func mouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        let pt = convert(event.locationInWindow, from: nil)
        dragOrigin = pt
        lastDragPoint = pt
        totalDragDistance = 0
    }

    public override func mouseDragged(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard let prev = lastDragPoint else {
            lastDragPoint = pt
            return
        }
        let dx = Float(pt.x - prev.x)
        let dy = Float(pt.y - prev.y)
        totalDragDistance += hypot(pt.x - prev.x, pt.y - prev.y)
        lastDragPoint = pt

        let isPan = event.modifierFlags.contains(.option) || event.modifierFlags.contains(.shift)
        Task { @MainActor [weak self] in
            guard let session = self?.session else { return }
            if isPan {
                session.pan(dx: dx, dy: -dy)
            } else {
                session.orbit(deltaYaw: dx * 0.008, deltaPitch: -dy * 0.008)
            }
        }
    }

    public override func mouseUp(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let wasClick = totalDragDistance < 4.0
        dragOrigin = nil
        lastDragPoint = nil
        totalDragDistance = 0

        guard wasClick, bounds.width > 0, bounds.height > 0 else { return }
        let u = Float(max(0.0, min(1.0, pt.x / bounds.width)))
        let v = Float(max(0.0, min(1.0, 1.0 - (pt.y / bounds.height))))
        Task { @MainActor [weak self] in
            self?.session?.tapOrClick(normU: u, normV: v)
        }
    }

    public override func rightMouseDown(with event: NSEvent) {
        window?.makeFirstResponder(self)
        lastDragPoint = convert(event.locationInWindow, from: nil)
    }

    public override func rightMouseDragged(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard let prev = lastDragPoint else {
            lastDragPoint = pt
            return
        }
        let dx = Float(pt.x - prev.x)
        let dy = Float(pt.y - prev.y)
        lastDragPoint = pt
        Task { @MainActor [weak self] in
            self?.session?.pan(dx: dx, dy: -dy)
        }
    }

    public override func scrollWheel(with event: NSEvent) {
        let delta = Float(event.scrollingDeltaY)
        guard abs(delta) > 0.01 else { return }
        Task { @MainActor [weak self] in
            self?.session?.zoom(delta: delta * 4.0)
        }
    }

    public override func magnify(with event: NSEvent) {
        let delta = Float(event.magnification) * 180.0
        Task { @MainActor [weak self] in
            self?.session?.zoom(delta: delta)
        }
    }

    // MARK: - Keyboard

    public override func keyDown(with event: NSEvent) {
        guard let symbol = Self.mapKeySymbol(event) else {
            super.keyDown(with: event)
            return
        }
        if !event.isARepeat {
            activeKeys.insert(symbol)
            updateFlyTimer()
            Task { @MainActor [weak self] in
                self?.session?.sendKey(symbol, pressed: true)
            }
        }
    }

    public override func keyUp(with event: NSEvent) {
        guard let symbol = Self.mapKeySymbol(event) else {
            super.keyUp(with: event)
            return
        }
        activeKeys.remove(symbol)
        updateFlyTimer()
        Task { @MainActor [weak self] in
            self?.session?.sendKey(symbol, pressed: false)
        }
    }

    private func updateFlyTimer() {
        let flyKeys: Set<String> = ["W", "A", "S", "D", "Q", "E", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]
        if activeKeys.isDisjoint(with: flyKeys) {
            flyTimer?.invalidate()
            flyTimer = nil
            return
        }
        guard flyTimer == nil else { return }
        flyTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / 60.0, repeats: true) { [weak self] _ in
            guard let self else { return }
            var forward: Float = 0
            var right: Float = 0
            var up: Float = 0
            if self.activeKeys.contains("W") || self.activeKeys.contains("ArrowUp") { forward += 1 }
            if self.activeKeys.contains("S") || self.activeKeys.contains("ArrowDown") { forward -= 1 }
            if self.activeKeys.contains("D") || self.activeKeys.contains("ArrowRight") { right += 1 }
            if self.activeKeys.contains("A") || self.activeKeys.contains("ArrowLeft") { right -= 1 }
            if self.activeKeys.contains("E") { up += 1 }
            if self.activeKeys.contains("Q") { up -= 1 }
            guard forward != 0 || right != 0 || up != 0 else { return }
            Task { @MainActor [weak self] in
                self?.session?.flyInput(forward: forward, right: right, up: up, dt: 1.0 / 60.0)
            }
        }
    }

    private static func mapKeySymbol(_ event: NSEvent) -> String? {
        switch event.keyCode {
        case 49: return "Space"
        case 36: return "Enter"
        case 53: return "Escape"
        case 126: return "ArrowUp"
        case 125: return "ArrowDown"
        case 123: return "ArrowLeft"
        case 124: return "ArrowRight"
        default:
            guard let chars = event.charactersIgnoringModifiers?.uppercased(), !chars.isEmpty else {
                return nil
            }
            return chars
        }
    }
}

public struct ViewportOverlayView: View {
    @ObservedObject var session: EngineSession
    let onBackToLibrary: () -> Void

    public init(session: EngineSession, onBackToLibrary: @escaping () -> Void) {
        self.session = session
        self.onBackToLibrary = onBackToLibrary
    }

    public var body: some View {
        ZStack {
            MetalViewportView(session: session)
                .ignoresSafeArea()

            VStack {
                topBar
                Spacer()
                if session.isHudVisible, let hud = session.hudState {
                    hudOverlay(hud)
                }
                if let error = session.lastError {
                    errorBanner(error)
                }
            }
            .padding(14)
        }
    }

    private var topBar: some View {
        HStack(spacing: 10) {
            Button(action: onBackToLibrary) {
                Label("Library", systemImage: "chevron.left")
            }
            .buttonStyle(.bordered)

            Text(session.activeTitle)
                .font(.headline)
                .lineLimit(1)

            if let snap = session.stateSnapshot {
                let fpsText = snap.meta?.fps.map { String(format: "%.0f fps", $0) } ?? ""
                let sppText = snap.spp.map { "\($0) spp" } ?? ""
                let badge = [fpsText, sppText].filter { !$0.isEmpty }.joined(separator: " · ")
                if !badge.isEmpty {
                    Text(badge)
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(.ultraThinMaterial, in: Capsule())
                }
            }

            Spacer()

            Button {
                session.isHudVisible.toggle()
            } label: {
                Image(systemName: session.isHudVisible ? "rectangle.inset.filled.and.person.filled" : "rectangle")
            }
            .help("Toggle HUD")
            .buttonStyle(.bordered)

            Button {
                session.resetCamera()
            } label: {
                Image(systemName: "arrow.counterclockwise")
            }
            .help("Reset Camera (R)")
            .buttonStyle(.bordered)

            Button {
                session.reloadCurrent()
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .help("Reload Scene (Cmd+R)")
            .buttonStyle(.bordered)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
    }

    private func hudOverlay(_ hud: HUDState) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            if let title = hud.message?.title, !title.isEmpty {
                Text(title)
                    .font(.headline)
            }
            if let body = hud.message?.body, !body.isEmpty {
                Text(body)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            if let items = hud.items, !items.isEmpty {
                HStack(spacing: 12) {
                    ForEach(items, id: \.stableId) { item in
                        VStack(alignment: .leading, spacing: 2) {
                            if let label = item.label {
                                Text(label)
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                            }
                            if let value = item.value {
                                Text(value)
                                    .font(.callout.monospacedDigit().weight(.semibold))
                            }
                        }
                    }
                }
            }
        }
        .padding(12)
        .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func errorBanner(_ message: String) -> some View {
        HStack {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.yellow)
            Text(message)
                .font(.caption)
                .lineLimit(2)
            Spacer()
            Button("Dismiss") {
                session.clearError()
            }
            .buttonStyle(.borderless)
        }
        .padding(10)
        .background(.red.opacity(0.22), in: RoundedRectangle(cornerRadius: 10, style: .continuous))
    }
}
