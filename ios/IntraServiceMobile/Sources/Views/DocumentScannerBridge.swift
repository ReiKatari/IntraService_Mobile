import PhotosUI
import SwiftUI
import UIKit
import VisionKit

struct VisionDocumentScannerView: UIViewControllerRepresentable {
    let onScanComplete: (UIImage?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onScanComplete: onScanComplete)
    }

    func makeUIViewController(context: Context) -> VNDocumentCameraViewController {
        let vc = VNDocumentCameraViewController()
        vc.delegate = context.coordinator
        return vc
    }

    func updateUIViewController(_ uiViewController: VNDocumentCameraViewController, context: Context) {}

    final class Coordinator: NSObject, VNDocumentCameraViewControllerDelegate {
        let onScanComplete: (UIImage?) -> Void
        init(onScanComplete: @escaping (UIImage?) -> Void) {
            self.onScanComplete = onScanComplete
        }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFinishWith scan: VNDocumentCameraScan) {
            let img = scan.pageCount > 0 ? scan.imageOfPage(at: 0) : nil
            controller.dismiss(animated: true) {
                self.onScanComplete(img)
            }
        }

        func documentCameraViewControllerDidCancel(_ controller: VNDocumentCameraViewController) {
            controller.dismiss(animated: true) {
                self.onScanComplete(nil)
            }
        }

        func documentCameraViewController(_ controller: VNDocumentCameraViewController, didFailWithError error: Error) {
            controller.dismiss(animated: true) {
                self.onScanComplete(nil)
            }
        }
    }
}

struct SystemCameraPickerView: UIViewControllerRepresentable {
    let sourceType: UIImagePickerController.SourceType
    let onPicked: (UIImage?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPicked: onPicked)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = UIImagePickerController.isSourceTypeAvailable(sourceType) ? sourceType : .photoLibrary
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let onPicked: (UIImage?) -> Void
        init(onPicked: @escaping (UIImage?) -> Void) {
            self.onPicked = onPicked
        }

        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            let image = info[.originalImage] as? UIImage
            picker.dismiss(animated: true) {
                self.onPicked(image)
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            picker.dismiss(animated: true) {
                self.onPicked(nil)
            }
        }
    }
}

struct PhotoReviewSheet: View {
    let rawImage: UIImage
    let preselectedDocType: PhotoDocumentType?
    let onAttach: (UIImage, DocumentEnhancementVariant, PhotoDocumentType) -> Void
    let onCancel: () -> Void

    @State private var selectedVariant: DocumentEnhancementVariant = .scanBW
    @State private var selectedDocType: PhotoDocumentType?
    @State private var renderedCache: [DocumentEnhancementVariant: UIImage] = [:]

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 14) {
                    let displayImg = renderedCache[selectedVariant] ?? rawImage
                    Image(uiImage: displayImg)
                        .resizable()
                        .scaledToFit()
                        .frame(maxHeight: 340)
                        .background(Color.black.opacity(0.9))
                        .clipShape(RoundedRectangle(cornerRadius: 14))

                    Picker("Режим обработки", selection: $selectedVariant) {
                        ForEach(DocumentEnhancementVariant.allCases) { v in
                            Text(v.title).tag(v)
                        }
                    }
                    .pickerStyle(.segmented)

                    VStack(alignment: .leading, spacing: 8) {
                        Text("Выберите тип документа:")
                            .font(.subheadline.weight(.bold))
                            .foregroundColor(IntraColors.textPrimary)

                        ForEach(PhotoDocumentType.allCases) { dt in
                            Button {
                                selectedDocType = dt
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text("\(dt.shortTitle) - \(dt.fullTitle)")
                                            .font(.subheadline.weight(.semibold))
                                        Text(dt.descriptionText)
                                            .font(.caption)
                                            .foregroundColor(IntraColors.textSecondary)
                                    }
                                    Spacer()
                                    if selectedDocType == dt {
                                        Image(systemName: "checkmark.circle.fill")
                                            .foregroundColor(IntraColors.emeraldSuccess)
                                    }
                                }
                                .padding(12)
                                .background(selectedDocType == dt ? IntraColors.emeraldTint : IntraColors.surfaceMuted)
                                .clipShape(RoundedRectangle(cornerRadius: 12))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12)
                                        .stroke(selectedDocType == dt ? IntraColors.emeraldSuccess : IntraColors.subtleBorder, lineWidth: 1)
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }

                    Button {
                        guard let dt = selectedDocType else { return }
                        let finalImg = renderedCache[selectedVariant] ?? ImageProcessor.applyVariant(selectedVariant, to: rawImage)
                        onAttach(finalImg, selectedVariant, dt)
                    } label: {
                        Text("Прикрепить документ")
                            .font(.headline)
                            .frame(maxWidth: .infinity)
                            .frame(height: 50)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(IntraColors.brandPrimary)
                    .disabled(selectedDocType == nil)
                }
                .padding(16)
            }
            .background(IntraColors.backgroundIce)
            .navigationTitle("Проверка скана")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Отмена", action: onCancel)
                }
            }
            .onAppear {
                selectedDocType = preselectedDocType
                prepareVariants()
            }
        }
    }

    private func prepareVariants() {
        Task.detached(priority: .userInitiated) {
            let bw = ImageProcessor.applyVariant(.scanBW, to: rawImage)
            let col = ImageProcessor.applyVariant(.color, to: rawImage)
            let orig = ImageProcessor.applyVariant(.original, to: rawImage)
            await MainActor.run {
                renderedCache[.scanBW] = bw
                renderedCache[.color] = col
                renderedCache[.original] = orig
            }
        }
    }
}
