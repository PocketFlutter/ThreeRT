import AVFoundation
import SwiftUI
import UIKit

public struct QRScannerView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var manualURL: String = ""
    @State private var cameraError: String?

    let onScanned: (String) -> Void

    public init(onScanned: @escaping (String) -> Void) {
        self.onScanned = onScanned
    }

    private var hasCamera: Bool {
        AVCaptureDevice.default(for: .video) != nil
    }

    public var body: some View {
        NavigationStack {
            VStack(spacing: 16) {
                if hasCamera && cameraError == nil {
                    ZStack(alignment: .bottom) {
                        QRCameraPreviewControllerRepresentable(
                            onCodeDetected: { code in
                                onScanned(code)
                                dismiss()
                            },
                            onError: { err in
                                cameraError = err
                            }
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))

                        Text("Point camera at the QR code printed by `threert dev`")
                            .font(.caption)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .background(.ultraThinMaterial, in: Capsule())
                            .padding(.bottom, 16)
                    }
                    .frame(maxHeight: 420)
                } else {
                    VStack(spacing: 10) {
                        Image(systemName: "qrcode.viewfinder")
                            .font(.system(size: 48))
                            .foregroundStyle(.secondary)
                        Text(cameraError ?? "Camera unavailable in this environment")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .multilineTextAlignment(.center)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(24)
                    .background(Color.secondary.opacity(0.1), in: RoundedRectangle(cornerRadius: 16))
                }

                VStack(alignment: .leading, spacing: 8) {
                    Text("Or enter `threert://` URL manually")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    HStack {
                        TextField("threert://192.168.1.10:8790", text: $manualURL)
                            .textFieldStyle(.roundedBorder)
                            .keyboardType(.URL)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                        Button("Connect") {
                            let trimmed = manualURL.trimmingCharacters(in: .whitespacesAndNewlines)
                            guard !trimmed.isEmpty else { return }
                            onScanned(trimmed)
                            dismiss()
                        }
                        .buttonStyle(.borderedProminent)
                        .disabled(manualURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }

                Spacer()
            }
            .padding(16)
            .navigationTitle("Scan `threert dev` QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") {
                        dismiss()
                    }
                }
            }
        }
    }
}

private struct QRCameraPreviewControllerRepresentable: UIViewControllerRepresentable {
    let onCodeDetected: (String) -> Void
    let onError: (String) -> Void

    func makeUIViewController(context: Context) -> QRCameraViewController {
        let controller = QRCameraViewController()
        controller.onCodeDetected = onCodeDetected
        controller.onError = onError
        return controller
    }

    func updateUIViewController(_ uiViewController: QRCameraViewController, context: Context) {}
}

private final class QRCameraViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onCodeDetected: ((String) -> Void)?
    var onError: ((String) -> Void)?

    private let captureSession = AVCaptureSession()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var didEmitCode = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        configureCaptureSession()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        if captureSession.isRunning {
            captureSession.stopRunning()
        }
    }

    private func configureCaptureSession() {
        guard let videoCaptureDevice = AVCaptureDevice.default(for: .video) else {
            onError?("No camera device available.")
            return
        }

        let videoInput: AVCaptureDeviceInput
        do {
            videoInput = try AVCaptureDeviceInput(device: videoCaptureDevice)
        } catch {
            onError?("Camera permission denied or unavailable.")
            return
        }

        guard captureSession.canAddInput(videoInput) else {
            onError?("Unable to configure camera input.")
            return
        }
        captureSession.addInput(videoInput)

        let metadataOutput = AVCaptureMetadataOutput()
        guard captureSession.canAddOutput(metadataOutput) else {
            onError?("Unable to configure QR metadata output.")
            return
        }
        captureSession.addOutput(metadataOutput)
        metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
        metadataOutput.metadataObjectTypes = [.qr]

        let preview = AVCaptureVideoPreviewLayer(session: captureSession)
        preview.frame = view.bounds
        preview.videoGravity = .resizeAspectFill
        view.layer.addSublayer(preview)
        previewLayer = preview

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.captureSession.startRunning()
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !didEmitCode,
              let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              let code = readable.stringValue,
              !code.isEmpty else {
            return
        }
        didEmitCode = true
        captureSession.stopRunning()
        onCodeDetected?(code)
    }
}
