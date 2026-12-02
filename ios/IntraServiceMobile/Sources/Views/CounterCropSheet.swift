import SwiftUI
import UIKit

struct CounterCropSheet: View {
    let image: UIImage
    let initialNormalizedRect: NormalizedCounterRect?
    let onRecognized: (String) -> Void
    let onCancel: () -> Void

    @State private var cropRect = CGRect(x: 0.45, y: 0.25, width: 0.45, height: 0.16)
    @State private var dragStart: CGPoint?
    @State private var isRecognizing = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 14) {
                Text("Проведите пальцем по фото АВР, чтобы выделить поле со счётчиком копий.")
                    .font(.footnote)
                    .foregroundColor(IntraColors.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)

                GeometryReader { geo in
                    let aspect = image.size.height > 0 ? (image.size.width / image.size.height) : 0.75
                    let displayW = geo.size.width
                    let displayH = min(geo.size.height, displayW / max(0.3, aspect))
                    let originY = (geo.size.height - displayH) * 0.5

                    ZStack(alignment: .topLeading) {
                        Image(uiImage: image)
                            .resizable()
                            .frame(width: displayW, height: displayH)
                            .position(x: displayW * 0.5, y: geo.size.height * 0.5)

                        Rectangle()
                            .stroke(IntraColors.emeraldSuccess, lineWidth: 2.5)
                            .background(IntraColors.emeraldSuccess.opacity(0.16))
                            .frame(width: cropRect.width * displayW, height: cropRect.height * displayH)
                            .position(
                                x: (cropRect.origin.x + cropRect.width * 0.5) * displayW,
                                y: originY + (cropRect.origin.y + cropRect.height * 0.5) * displayH
                            )
                    }
                    .contentShape(Rectangle())
                    .gesture(
                        DragGesture(minimumDistance: 4)
                            .onChanged { value in
                                let start = dragStart ?? value.startLocation
                                dragStart = start
                                func norm(_ p: CGPoint) -> CGPoint {
                                    CGPoint(
                                        x: min(1, max(0, p.x / max(1, displayW))),
                                        y: min(1, max(0, (p.y - originY) / max(1, displayH)))
                                    )
                                }
                                let a = norm(start)
                                let b = norm(value.location)
                                let x = min(a.x, b.x)
                                let y = min(a.y, b.y)
                                let w = max(0.06, abs(b.x - a.x))
                                let h = max(0.04, abs(b.y - a.y))
                                cropRect = CGRect(x: x, y: y, width: min(1 - x, w), height: min(1 - y, h))
                            }
                            .onEnded { _ in
                                dragStart = nil
                            }
                    )
                }
                .background(Color.black.opacity(0.88))
                .clipShape(RoundedRectangle(cornerRadius: 14))

                if let err = errorMessage {
                    Text(err)
                        .font(.caption.weight(.semibold))
                        .foregroundColor(IntraColors.errorRed)
                }

                Button {
                    recognizeSelection()
                } label: {
                    if isRecognizing {
                        ProgressView().tint(.white).frame(maxWidth: .infinity).frame(height: 48)
                    } else {
                        Text("Распознать цифры")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .frame(height: 48)
                    }
                }
                .buttonStyle(.borderedProminent)
                .tint(IntraColors.brandPrimary)
                .disabled(isRecognizing)
            }
            .padding(16)
            .background(IntraColors.backgroundIce)
            .navigationTitle("Область счётчика на АВР")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Отмена", action: onCancel)
                }
            }
            .onAppear {
                if let r = initialNormalizedRect {
                    cropRect = CGRect(x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top)
                }
            }
        }
    }

    private func recognizeSelection() {
        isRecognizing = true
        errorMessage = nil
        Task {
            let value = await AvrVisionRecognizer.recognizeDigitsInCropRect(image: image, normalizedRect: cropRect)
            await MainActor.run {
                isRecognizing = false
                if let value, !value.isEmpty {
                    onRecognized(TaskSaveValidator.normalizeCounterDigits(value))
                } else {
                    errorMessage = "Не удалось распознать цифры в выделенной области"
                }
            }
        }
    }
}
