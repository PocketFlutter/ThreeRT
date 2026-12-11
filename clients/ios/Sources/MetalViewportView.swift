import QuartzCore
import SwiftUI
import UIKit

public struct MetalViewportView: UIViewRepresentable {
    @ObservedObject var session: EngineSession

    public init(session: EngineSession) {
        self.session = session
    }

    public func makeUIView(context: Context) -> MetalHostUIView {
        MetalHostUIView(session: session)
    }

    public func updateUIView(_ uiView: MetalHostUIView, context: Context) {
        uiView.session = session
    }
}

public final class MetalHostUIView: UIView, UIGestureRecognizerDelegate {
    weak var session: EngineSession?
    private var didAttachLayer = false

    public override class var layerClass: AnyClass {
        CAMetalLayer.self
    }

    init(session: EngineSession) {
        self.session = session
        super.init(frame: .zero)
        isMultipleTouchEnabled = true
        backgroundColor = .black
        setupGestures()
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    public override func didMoveToWindow() {
        super.didMoveToWindow()
        attachOrResizeLayer()
    }

    public override func layoutSubviews() {
        super.layoutSubviews()
        attachOrResizeLayer()
    }

    private func attachOrResizeLayer() {
        guard let metalLayer = layer as? CAMetalLayer else { return }
        let scale = Float(max(1.0, window?.screen.scale ?? UIScreen.main.scale))
        metalLayer.contentsScale = CGFloat(scale)
        metalLayer.framebufferOnly = true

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

    private func setupGestures() {
        let orbitPan = UIPanGestureRecognizer(target: self, action: #selector(handleOrbitPan(_:)))
        orbitPan.minimumNumberOfTouches = 1
        orbitPan.maximumNumberOfTouches = 1
        orbitPan.delegate = self

        let twoFingerPan = UIPanGestureRecognizer(target: self, action: #selector(handleTwoFingerPan(_:)))
        twoFingerPan.minimumNumberOfTouches = 2
        twoFingerPan.maximumNumberOfTouches = 2
        twoFingerPan.delegate = self

        let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
        pinch.delegate = self

        let tap = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
        tap.numberOfTapsRequired = 1
        tap.delegate = self

        addGestureRecognizer(orbitPan)
        addGestureRecognizer(twoFingerPan)
        addGestureRecognizer(pinch)
        addGestureRecognizer(tap)
    }

    @objc private func handleOrbitPan(_ recognizer: UIPanGestureRecognizer) {
        let translation = recognizer.translation(in: self)
        recognizer.setTranslation(.zero, in: self)
        let dx = Float(translation.x)
        let dy = Float(translation.y)
        Task { @MainActor [weak self] in
            self?.session?.orbit(deltaYaw: dx * 0.008, deltaPitch: dy * 0.008)
        }
    }

    @objc private func handleTwoFingerPan(_ recognizer: UIPanGestureRecognizer) {
        let translation = recognizer.translation(in: self)
        recognizer.setTranslation(.zero, in: self)
        let dx = Float(translation.x)
        let dy = Float(translation.y)
        Task { @MainActor [weak self] in
            self?.session?.pan(dx: dx, dy: dy)
        }
    }

    @objc private func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
        let delta = Float(recognizer.scale - 1.0) * 180.0
        recognizer.scale = 1.0
        guard abs(delta) > 0.01 else { return }
        Task { @MainActor [weak self] in
            self?.session?.zoom(delta: delta)
        }
    }

    @objc private func handleTap(_ recognizer: UITapGestureRecognizer) {
        guard bounds.width > 0, bounds.height > 0 else { return }
        let pt = recognizer.location(in: self)
        let u = Float(max(0.0, min(1.0, pt.x / bounds.width)))
        let v = Float(max(0.0, min(1.0, pt.y / bounds.height)))
        Task { @MainActor [weak self] in
            self?.session?.tapOrClick(normU: u, normV: v)
        }
    }

    public func gestureRecognizer(
        _ gestureRecognizer: UIGestureRecognizer,
        shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
    ) -> Bool {
        if gestureRecognizer is UIPinchGestureRecognizer || otherGestureRecognizer is UIPinchGestureRecognizer {
            return true
        }
        return false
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
            .padding(12)
        }
    }

    private var topBar: some View {
        HStack(spacing: 8) {
            Button(action: onBackToLibrary) {
                Image(systemName: "chevron.left")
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
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                        .background(.ultraThinMaterial, in: Capsule())
                }
            }

            Spacer()

            Button {
                session.isHudVisible.toggle()
            } label: {
                Image(systemName: session.isHudVisible ? "rectangle.inset.filled.and.person.filled" : "rectangle")
            }
            .buttonStyle(.bordered)

            Button {
                session.resetCamera()
            } label: {
                Image(systemName: "arrow.counterclockwise")
            }
            .buttonStyle(.bordered)

            Button {
                session.reloadCurrent()
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.bordered)
        }
        .padding(.horizontal, 10)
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
                ScrollView(.horizontal, showsIndicators: false) {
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
