import CoreImage
import CoreImage.CIFilterBuiltins
import Foundation
import UIKit

enum DocumentEnhancementVariant: String, CaseIterable, Identifiable {
    case scanBW = "SCAN_BW"
    case color = "COLOR"
    case original = "ORIGINAL"

    var id: String { rawValue }

    var title: String {
        switch self {
        case .scanBW: return "Ч/Б Скан"
        case .color: return "Цвет"
        case .original: return "Оригинал"
        }
    }
}

enum ImageProcessor {
    private static let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    static func normalizedUpOrientation(_ image: UIImage, maxDimension: CGFloat = 1600) -> UIImage {
        let w = image.size.width
        let h = image.size.height
        let scale = min(1.0, maxDimension / max(w, h))
        let targetSize = CGSize(width: max(1, (w * scale).rounded()), height: max(1, (h * scale).rounded()))
        let renderer = UIGraphicsImageRenderer(size: targetSize)
        return renderer.image { _ in
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
    }

    static func applyVariant(_ variant: DocumentEnhancementVariant, to image: UIImage) -> UIImage {
        let base = normalizedUpOrientation(image, maxDimension: 1600)
        guard let ciInput = CIImage(image: base) else { return base }

        switch variant {
        case .original:
            return base
        case .color:
            let controls = CIFilter.colorControls()
            controls.inputImage = ciInput
            controls.contrast = 1.18
            controls.saturation = 1.06
            controls.brightness = 0.03
            if let out = controls.outputImage, let cg = ciContext.createCGImage(out, from: out.extent) {
                return UIImage(cgImage: cg)
            }
            return base
        case .scanBW:
            // Document-grade high-contrast monochrome scan preserving thin text strokes
            let docControls = CIFilter.colorControls()
            docControls.inputImage = ciInput
            docControls.saturation = 0.0
            docControls.contrast = 1.48
            docControls.brightness = 0.14

            let sharpen = CIFilter.sharpenLuminance()
            sharpen.inputImage = docControls.outputImage ?? ciInput
            sharpen.sharpness = 0.55

            if let out = sharpen.outputImage, let cg = ciContext.createCGImage(out, from: out.extent) {
                return UIImage(cgImage: cg)
            }
            return base
        }
    }

    static func saveJpegTemp(image: UIImage, nameWithoutExt: String) -> (url: URL, sizeBytes: Int64)? {
        let safe = nameWithoutExt.replacingOccurrences(of: "[^A-Za-z0-9_-]", with: "_", options: .regularExpression)
        let dest = OfflineStore.shared.tempUploadsDir.appendingPathComponent("\(safe)_\(UUID().uuidString.prefix(6)).jpg")
        guard let data = image.jpegData(compressionQuality: 0.84) else { return nil }
        do {
            try data.write(to: dest, options: .atomic)
            return (dest, Int64(data.count))
        } catch {
            return nil
        }
    }
}
