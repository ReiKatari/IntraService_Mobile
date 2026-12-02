import CoreGraphics
import Foundation
import UIKit
import Vision

struct SerialScanResult: Equatable {
    let serialNumber: String
    let source: String
}

enum EquipmentScanParser {
    private static let serialLabelPattern =
        "(?:serial\\s*(?:no\\.?|number|#)?|engine\\s*serial|machine\\s*serial|device\\s*serial|printer\\s*serial|product\\s*serial|ser\\.?\\s*no\\.?|\\bs/n\\b|\\bsn\\b|серийн[а-яa-z]*\\s*номер(?:\\s*(?:продукта|изделия|аппарата|принтера|устройства|мфу|машины))?|сер\\.?\\s*№|заводск[а-яa-z]*\\s*номер|зав\\.?\\s*№|номер\\s*(?:аппарата|устройства))\\s*[:=#-]?\\s*([A-Z0-9-]{5,24})"
    private static let cyrSerialLabelPattern =
        "се[рг][а-яa-z0-9]{2,9}\\s*н[а-яa-z]{2,5}(?:\\s+[а-яa-z]{4,10})?\\s*[:=#-]?\\s*([a-z0-9-]{5,24})"
    private static let knownPrinterSerialPattern =
        "^(?:CN|JP|VN|PH|MX|BR|US|SG|TH|MY|CZ|HU|TW|VR|L5|Q7|Z9|E7)[A-Z0-9]{8,13}$"
    private static let standaloneSerialPattern =
        "^(?:(?=.*[A-Z])(?=.*\\d)[A-Z0-9-]{8,24}|\\d{10,18})$"

    static func normalizePrinterSerial(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\s+", with: "", options: .regularExpression)
            .uppercased()
            .replacingOccurrences(of: "O", with: "0")
            .replacingOccurrences(of: "О", with: "0")
    }

    static func toCyrillicLookalike(_ raw: String) -> String {
        let map: [Character: Character] = [
            "a": "а", "b": "в", "c": "с", "e": "е", "h": "н", "k": "к", "m": "м", "o": "о", "p": "р",
            "t": "т", "x": "х", "y": "у", "n": "п", "r": "г", "u": "и", "l": "л", "0": "о"
        ]
        return String(raw.lowercased().replacingOccurrences(of: "ё", with: "е").map { map[$0] ?? $0 })
    }

    static func isNonSerialLabelCode(_ rawToken: String, fullLine: String = "") -> Bool {
        let token = normalizePrinterSerial(rawToken)
        let lineLower = fullLine.lowercased()
        if token.count < 5 { return true }
        if matches(token, "^HTTP|^WWW\\.|\\.COM$|\\.RU$") { return true }
        if matches(rawToken.trimmingCharacters(in: .whitespacesAndNewlines), "^\\d{1,3}(?:\\.\\d{1,3}){3}$") { return true }
        if matches(token, "^\\d{2}[A-Z]\\d{4}-\\d{3}$") { return true }
        if matches(token, "^[A-Z0-9]+-0\\d{2}$") { return true }
        if matches(token, "^(?:DA|BOISB|RMN|REV|FRU|PN)\\d*") && token.count <= 12 { return true }
        if matches(token, "^\\d{3}-\\d{3}V$") || matches(lineLower, "220-240v|100-127v|50/60hz") { return true }
        if matches(lineLower, "\\bp/n\\b|\\bfru\\b|\\brev\\b|\\brmn\\b|imda|regulatory|voltage|rating|артикул|версия|микропрог") {
            return true
        }
        return false
    }

    static func extractLabeledSerialFromOcrLines(_ lines: [String], barcodes: [String] = []) -> SerialScanResult? {
        func isReasonableSerial(_ s: String) -> Bool {
            guard s.count >= 6, s.count <= 24 else { return false }
            if matches(s, "^\\d{8}$"), let num = Int(s), num >= 19900101, num <= 20991231 { return false }
            return (s.contains(where: { $0.isASCII && $0.isLetter }) && s.contains(where: { $0.isASCII && $0.isNumber })) || s.count >= 10
        }

        let labelRx = try? NSRegularExpression(pattern: serialLabelPattern, options: .caseInsensitive)
        let cyrRx = try? NSRegularExpression(pattern: cyrSerialLabelPattern, options: .caseInsensitive)
        let nextLineCueRx = try? NSRegularExpression(pattern: "(?:s/n|серийн[а-яa-z]*\\s*номер(?:\\s*продукта)?|serial\\s*number)\\s*[:=#-]?\\s*$", options: .caseInsensitive)

        for (idx, rawLine) in lines.enumerated() {
            let line = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty { continue }

            var extracted: String?
            if let rx = labelRx, let m = rx.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) {
                extracted = (line as NSString).substring(with: m.range(at: 1))
            } else if let rx = cyrRx {
                let cyr = toCyrillicLookalike(line)
                if let m = rx.firstMatch(in: cyr, range: NSRange(cyr.startIndex..., in: cyr)) {
                    extracted = (cyr as NSString).substring(with: m.range(at: 1))
                }
            }

            if let token = extracted {
                let norm = normalizePrinterSerial(token)
                if isReasonableSerial(norm) && !isNonSerialLabelCode(norm, fullLine: line) {
                    return SerialScanResult(serialNumber: norm, source: "OCR_LABELED")
                }
            }

            if let cueRx = nextLineCueRx,
               cueRx.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) != nil,
               idx + 1 < lines.count {
                let nextToken = normalizePrinterSerial(lines[idx + 1])
                if isReasonableSerial(nextToken) && !isNonSerialLabelCode(nextToken, fullLine: lines[idx + 1]) {
                    return SerialScanResult(serialNumber: nextToken, source: "OCR_NEXT_LINE")
                }
            }
        }

        for bc in barcodes {
            let norm = normalizePrinterSerial(bc)
            if matches(norm, standaloneSerialPattern) && !isNonSerialLabelCode(norm, fullLine: bc) {
                return SerialScanResult(serialNumber: norm, source: "BARCODE")
            }
        }

        let isConfigDoc = lines.contains { matches($0.lowercased(), "конфигурац|самопроверк|configuration|status\\s+page|серийный\\s+номер") }
        if isConfigDoc {
            for line in lines {
                if matches(line.lowercased(), "форматер|formatter|версия|firmware|дата|date|ip|mac") { continue }
                let tokens = line.components(separatedBy: CharacterSet(charactersIn: " ,;=()"))
                for t in tokens {
                    let norm = normalizePrinterSerial(t)
                    let letters = norm.filter { $0.isASCII && $0.isLetter }.count
                    let digits = norm.filter { $0.isASCII && $0.isNumber }.count
                    if matches(norm, knownPrinterSerialPattern) && letters >= 3 && digits >= 3 {
                        return SerialScanResult(serialNumber: norm, source: "CONFIG_PREFIX")
                    }
                }
            }
        }
        return nil
    }

    private static func matches(_ text: String, _ pattern: String) -> Bool {
        guard let rx = try? NSRegularExpression(pattern: pattern, options: []) else { return false }
        return rx.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    static func scanBarcodesAndOcr(cgImage: CGImage, orientation: CGImagePropertyOrientation = .up) async -> SerialScanResult? {
        let barcodes: [String] = await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                var found: [String] = []
                let req = VNDetectBarcodesRequest { r, _ in
                    guard let results = r.results as? [VNBarcodeObservation] else { return }
                    found = results.compactMap(\.payloadStringValue)
                }
                let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation)
                try? handler.perform([req])
                continuation.resume(returning: found)
            }
        }
        let boxes = await AvrVisionRecognizer.runVisionTextRecognition(cgImage: cgImage, orientation: orientation)
        let lines = AvrCounterParser.clusterBoxesIntoRows(boxes).map(\.text)
        return extractLabeledSerialFromOcrLines(lines, barcodes: barcodes)
    }
}
