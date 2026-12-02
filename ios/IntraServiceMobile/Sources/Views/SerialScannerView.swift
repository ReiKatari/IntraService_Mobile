@preconcurrency import AVFoundation
import SwiftUI
import UIKit

final class SerialCameraController: NSObject, ObservableObject, AVCaptureVideoDataOutputSampleBufferDelegate {
    @Published var foundSerial: String = ""
    @Published var statusText: String = "Наведите камеру на штрихкод или шильдик S/N"
    @Published var torchOn: Bool = false
    @Published var zoomFactor: CGFloat = 1.0

    let session = AVCaptureSession()
    private let videoOutput = AVCaptureVideoDataOutput()
    private let queue = DispatchQueue(label: "intra.serial.camera")
    private var lastScanTime: Date = .distantPast
    private var isAnalyzing = false

    func start() {
        guard !session.isRunning else { return }
        session.beginConfiguration()
        session.sessionPreset = .hd1280x720
        if let device = AVCaptureDevice.default(.builtInWideAngleCamera, for: .video, position: .back),
           let input = try? AVCaptureDeviceInput(device: device),
           session.canAddInput(input) {
            session.addInput(input)
        }
        videoOutput.setSampleBufferDelegate(self, queue: queue)
        videoOutput.alwaysDiscardsLateVideoFrames = true
        if session.canAddOutput(videoOutput) {
            session.addOutput(videoOutput)
        }
        session.commitConfiguration()
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.startRunning()
        }
    }

    func stop() {
        guard session.isRunning else { return }
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.session.stopRunning()
        }
    }

    func toggleTorch() {
        guard let device = AVCaptureDevice.default(for: .video), device.hasTorch else { return }
        try? device.lockForConfiguration()
        torchOn.toggle()
        device.torchMode = torchOn ? .on : .off
        device.unlockForConfiguration()
    }

    func setZoom(_ factor: CGFloat) {
        guard let device = AVCaptureDevice.default(for: .video) else { return }
        let clamped = min(max(1.0, factor), device.activeFormat.videoMaxZoomFactor)
        try? device.lockForConfiguration()
        device.videoZoomFactor = clamped
        device.unlockForConfiguration()
        zoomFactor = factor
    }

    func captureOutput(_ output: AVCaptureOutput, didOutput sampleBuffer: CMSampleBuffer, from connection: AVCaptureConnection) {
        let now = Date()
        guard !isAnalyzing, now.timeIntervalSince(lastScanTime) > 0.75,
              let pixelBuf = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return
        }
        isAnalyzing = true
        lastScanTime = now
        let ciImg = CIImage(cvPixelBuffer: pixelBuf)
        let ctx = CIContext()
        guard let cgImg = ctx.createCGImage(ciImg, from: ciImg.extent) else {
            isAnalyzing = false
            return
        }
        Task {
            let res = await EquipmentScanParser.scanBarcodesAndOcr(cgImage: cgImg, orientation: .right)
            await MainActor.run {
                if let res {
                    self.foundSerial = res.serialNumber
                    self.statusText = "Найден S/N: \(res.serialNumber)"
                }
                self.isAnalyzing = false
            }
        }
    }
}

struct CameraPreviewLayerView: UIViewRepresentable {
    let session: AVCaptureSession

    func makeUIView(context: Context) -> PreviewUIView {
        let v = PreviewUIView()
        v.previewLayer.session = session
        v.previewLayer.videoGravity = .resizeAspectFill
        return v
    }

    func updateUIView(_ uiView: PreviewUIView, context: Context) {}

    final class PreviewUIView: UIView {
        override class var layerClass: AnyClass { AVCaptureVideoPreviewLayer.self }
        var previewLayer: AVCaptureVideoPreviewLayer { layer as! AVCaptureVideoPreviewLayer }
    }
}

struct SerialScannerView: View {
    let initialSerial: String
    let onConfirm: (String) -> Void
    let onCancel: () -> Void

    @StateObject private var camera = SerialCameraController()
    @State private var manualInput: String = ""

    var body: some View {
        NavigationStack {
            VStack(spacing: 12) {
                ZStack {
                    CameraPreviewLayerView(session: camera.session)
                        .frame(height: 290)
                        .clipShape(RoundedRectangle(cornerRadius: 16))
                    RoundedRectangle(cornerRadius: 12)
                        .stroke(IntraColors.brandCyan, lineWidth: 2)
                        .padding(.horizontal, 28)
                        .padding(.vertical, 76)
                }

                HStack(spacing: 10) {
                    Button {
                        camera.setZoom(camera.zoomFactor < 1.5 ? 2.0 : 1.0)
                    } label: {
                        Label(camera.zoomFactor < 1.5 ? "1x" : "2x", systemImage: "magnifyingglass")
                    }
                    .buttonStyle(.bordered)

                    Button {
                        camera.toggleTorch()
                    } label: {
                        Label(camera.torchOn ? "Фонарик ВКЛ" : "Фонарик", systemImage: camera.torchOn ? "flashlight.on.fill" : "flashlight.off.fill")
                    }
                    .buttonStyle(.bordered)
                }

                Text(camera.statusText)
                    .font(.footnote.weight(.medium))
                    .foregroundColor(IntraColors.skyText)
                    .padding(10)
                    .frame(maxWidth: .infinity)
                    .background(IntraColors.skyTint)
                    .clipShape(RoundedRectangle(cornerRadius: 10))

                VStack(alignment: .leading, spacing: 6) {
                    Text("Серийный номер (автозамена O -> 0):")
                        .font(.caption.weight(.semibold))
                        .foregroundColor(IntraColors.textSecondary)
                    TextField("Например: CNG9D4V0G3", text: $manualInput)
                        .textInputAutocapitalization(.characters)
                        .autocorrectionDisabled()
                        .padding(12)
                        .background(IntraColors.surfaceMuted)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                        .overlay(RoundedRectangle(cornerRadius: 12).stroke(IntraColors.subtleBorder))
                }

                Button {
                    let normalized = EquipmentScanParser.normalizePrinterSerial(manualInput.isEmpty ? camera.foundSerial : manualInput)
                    onConfirm(normalized)
                } label: {
                    Text("Применить S/N")
                        .font(.headline)
                        .frame(maxWidth: .infinity)
                        .frame(height: 48)
                }
                .buttonStyle(.borderedProminent)
                .tint(IntraColors.brandPrimary)
                .disabled(manualInput.trimmingCharacters(in: .whitespaces).isEmpty && camera.foundSerial.isEmpty)

                Spacer()
            }
            .padding(16)
            .background(IntraColors.backgroundIce)
            .navigationTitle("Сканировать серийный номер")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Отмена") {
                        camera.stop()
                        onCancel()
                    }
                }
            }
            .onAppear {
                manualInput = initialSerial
                camera.start()
            }
            .onDisappear {
                camera.stop()
            }
            .onChange(of: camera.foundSerial) { val in
                if !val.isEmpty {
                    manualInput = val
                }
            }
        }
    }
}
