import CoreGraphics
import Foundation
import UIKit
import Vision

enum CounterConfidence: String, Equatable {
    case high
    case medium
    case none
}

struct CounterParseResult: Equatable {
    let value: String?
    let confidence: CounterConfidence
    let matchedLine: String?
    let matchedRowIndex: Int?
}

struct OcrBoxLine: Hashable {
    let text: String
    let left: CGFloat
    let top: CGFloat
    let right: CGFloat
    let bottom: CGFloat
}

struct ClusteredRow: Hashable {
    let text: String
    let left: CGFloat
    let top: CGFloat
    let right: CGFloat
    let bottom: CGFloat
}

struct NormalizedCounterRect: Equatable {
    let left: CGFloat
    let top: CGFloat
    let right: CGFloat
    let bottom: CGFloat
}

enum AvrCounterParser {
    private static let priorityPatterns: [String] = [
        "всего\\s+напечатано\\s+страниц",
        "всего\\s+отпечатано",
        "(?:всего|итого|обще[ем]?)\\s+(?:количеств[оа]|числ[оа])?\\s*(?:страниц|стр\\.?|копий|отпечатков)",
        "общ(?:ий|ее)\\s+(?:счетчик|пробег)",
        "счетчик\\s+(?:всего|итого|общ)",
        "total\\s+pages\\s+printed",
        "total\\s+impressions",
        "total\\s+billing\\s+impressions",
        "total\\s+(?:prints|printed|pages|copies|count|usage)",
        "life\\s+count",
        "engine\\s+page\\s+count",
        "page\\s+count(?:er)?",
        "billing\\s+meter",
        "meter\\s*1\\b",
        "total\\s*1\\b"
    ]

    private static let strictPatterns: [String] = [
        "счетчик",
        "пробег",
        "количество\\s+копий",
        "показани[яе]\\s+счетчика",
        "отпечатков",
        "напечатано\\s+страниц",
        "meter\\s+reading",
        "print\\s+count",
        "copy\\s+count",
        "\\bcounter\\b"
    ]

    private static let excludedMarkers: [String] = [
        "отсканир", "сканер", "апд", "факс", "замяти", "ошибок", "ошибка", "duplex", "двусторон",
        "dpi", "мбайт", "гбайт", "кбайт", "mb", "gb", "kb", "версия", "микропрог", "тайм-аут",
        "резкость", "контраст", "лоток", "формат бумаги", "сеть", "usb", "ip", "mac", "инн", "огрн",
        "бик", "кпп", "телефон", "тел.", "дата", "договор", "артикул", "инв.", "инвентар"
    ]

    private static let subCounterExcludeMarkers: [String] = [
        "сканер", "отсканир", "апд", "факс", "замяти", "ошибок", "дуплекс", "duplex", "scan", "fax", "adf", "jam"
    ]

    static func toHomoglyphSkeleton(_ raw: String) -> String {
        let map: [Character: Character] = [
            "a": "а", "b": "в", "c": "с", "e": "е", "h": "н", "k": "к", "m": "м", "o": "о", "p": "р",
            "t": "т", "x": "х", "y": "у", "n": "п", "r": "г", "u": "и", "w": "ш", "l": "л", "d": "д",
            "0": "о", "1": "и", "3": "з", "4": "ч", "6": "б"
        ]
        let low = raw.lowercased()
            .replacingOccurrences(of: "ё", with: "е")
            .replacingOccurrences(of: "й", with: "и")
        return String(low.map { map[$0] ?? $0 })
    }

    static func isTotalOrPrintedLine(_ line: String) -> Bool {
        let skel = toHomoglyphSkeleton(line)
        return skel.contains("всего") ||
            skel.contains("итого") ||
            skel.contains("напечатан") ||
            skel.contains("total") ||
            skel.contains("printed")
    }

    private static func stripNonCounterTokens(_ raw: String) -> String {
        var s = raw
        let patterns = [
            "\\b\\d{1,2}[./-]\\d{1,2}[./-]\\d{2,4}\\b",
            "\\b\\d{1,2}:\\d{2}(?::\\d{2})?\\b",
            "\\b\\d+\\.\\d+\\b",
            "(?:№|#)\\s*\\d+",
            "\\b[A-Za-zА-Яа-я]{2,}[A-Za-zА-Яа-я0-9-]*\\d+[A-Za-zА-Яа-я0-9-]*\\b"
        ]
        for p in patterns {
            s = s.replacingOccurrences(of: p, with: " ", options: .regularExpression)
        }
        return s
    }

    private static func isValueOnlyLine(_ raw: String) -> Bool {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return false }
        let digits = s.filter { $0.isNumber }.count
        let letters = s.filter { $0.isLetter }.count
        return digits >= 1 && letters <= 3
    }

    private static func extractTailInteger(from line: String, afterOffset offset: Int) -> String? {
        let safeIdx = min(line.count, max(0, offset))
        let startIdx = line.index(line.startIndex, offsetBy: safeIdx)
        let tail = stripNonCounterTokens(String(line[startIdx...]))
        guard let rx = try? NSRegularExpression(pattern: "(?:^|[^\\d])(\\d{1,3}(?:[\\s.'\\u00A0]\\d{3})+|\\d{1,8})(?!\\d)") else {
            return nil
        }
        let matches = rx.matches(in: tail, range: NSRange(tail.startIndex..., in: tail))
        for m in matches {
            let digits = (tail as NSString).substring(with: m.range(at: 1)).filter { $0.isASCII && $0.isNumber }
            if digits.count >= 1 && digits.count <= 8 {
                return digits
            }
        }
        return nil
    }

    static func findAdjacentPrintedSubCounterMax(lines: [String], targetIndex: Int) -> Int {
        var maxSub = 0
        let from = max(0, targetIndex - 3)
        let to = min(lines.count - 1, targetIndex + 3)
        guard from <= to else { return 0 }
        let endNumRx = try? NSRegularExpression(pattern: "(\\d{1,3}(?:[\\s.'\\u00A0]\\d{3})+|\\d{1,8})\\s*$")

        for i in from...to where i != targetIndex {
            let line = lines[i]
            let skel = toHomoglyphSkeleton(line)
            if subCounterExcludeMarkers.contains(where: { skel.contains($0) }) { continue }
            let isPrintedSub = skel.contains("отпечатано") ||
                skel.contains("напечатано") ||
                skel.contains("с копии") ||
                skel.contains("printed") ||
                skel.contains("copy print") ||
                skel.contains("print count")
            if isPrintedSub, let rx = endNumRx,
               let m = rx.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) {
                let digits = (line as NSString).substring(with: m.range(at: 1)).filter { $0.isASCII && $0.isNumber }
                if let val = Int(digits), val > maxSub {
                    maxSub = val
                }
            }
        }
        return maxSub
    }

    static func extractCounterFromLines(_ lines: [String]) -> CounterParseResult {
        guard !lines.isEmpty else {
            return CounterParseResult(value: nil, confidence: .none, matchedLine: nil, matchedRowIndex: nil)
        }

        func runPass(patterns: [String], checkExcluded: Bool, confidence: CounterConfidence) -> CounterParseResult? {
            let compiled = patterns.compactMap { try? NSRegularExpression(pattern: $0, options: .caseInsensitive) }
            for i in lines.indices {
                let line = lines[i].trimmingCharacters(in: .whitespacesAndNewlines)
                if line.isEmpty { continue }
                let skel = toHomoglyphSkeleton(line)
                if checkExcluded && excludedMarkers.contains(where: { skel.contains($0) }) { continue }

                var matchedRange: NSRange?
                for rx in compiled {
                    if let m = rx.firstMatch(in: skel, range: NSRange(skel.startIndex..., in: skel)) {
                        matchedRange = m.range
                        break
                    }
                }
                guard let mRange = matchedRange else { continue }

                var candidate = extractTailInteger(from: line, afterOffset: mRange.location + mRange.length)
                if candidate == nil && i + 1 < lines.count && isValueOnlyLine(lines[i + 1]) {
                    candidate = extractTailInteger(from: lines[i + 1], afterOffset: 0)
                }
                guard let validDigits = candidate else { continue }

                if isTotalOrPrintedLine(line), let numVal = Int(validDigits) {
                    let maxSub = findAdjacentPrintedSubCounterMax(lines: lines, targetIndex: i)
                    if maxSub > 0 && numVal < maxSub {
                        continue
                    }
                }
                return CounterParseResult(value: validDigits, confidence: confidence, matchedLine: line, matchedRowIndex: i)
            }
            return nil
        }

        if let p1 = runPass(patterns: priorityPatterns, checkExcluded: false, confidence: .high) {
            return p1
        }
        if let p2 = runPass(patterns: strictPatterns, checkExcluded: true, confidence: .medium) {
            return p2
        }
        return CounterParseResult(value: nil, confidence: .none, matchedLine: nil, matchedRowIndex: nil)
    }

    static func clusterBoxesIntoRows(_ items: [OcrBoxLine]) -> [ClusteredRow] {
        let valid = items.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !valid.isEmpty else { return [] }

        let sorted = valid.sorted {
            let cyA = ($0.top + $0.bottom) * 0.5
            let cyB = ($1.top + $1.bottom) * 0.5
            if cyA != cyB { return cyA < cyB }
            return $0.left < $1.left
        }

        struct Bucket {
            var items: [OcrBoxLine]
            var centerY: CGFloat
            var avgH: CGFloat
        }

        var buckets: [Bucket] = []
        for item in sorted {
            let cy = (item.top + item.bottom) * 0.5
            let h = max(8, item.bottom - item.top)
            var placed = false
            for idx in buckets.indices {
                let refH = max(8, buckets[idx].avgH)
                if abs(cy - buckets[idx].centerY) <= max(4, refH * 0.42) {
                    buckets[idx].items.append(item)
                    let count = CGFloat(buckets[idx].items.count)
                    buckets[idx].centerY = buckets[idx].items.reduce(0) { $0 + ($1.top + $1.bottom) * 0.5 } / count
                    buckets[idx].avgH = buckets[idx].items.reduce(0) { $0 + max(8, $1.bottom - $1.top) } / count
                    placed = true
                    break
                }
            }
            if !placed {
                buckets.append(Bucket(items: [item], centerY: cy, avgH: h))
            }
        }

        return buckets.compactMap { b in
            let lineItems = b.items.sorted { $0.left < $1.left }
            let joined = lineItems.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }
                .joined(separator: " ")
                .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !joined.isEmpty else { return nil }
            let l = lineItems.map(\.left).min() ?? 0
            let t = lineItems.map(\.top).min() ?? 0
            let r = lineItems.map(\.right).max() ?? 0
            let bt = lineItems.map(\.bottom).max() ?? 0
            return ClusteredRow(text: joined, left: l, top: t, right: r, bottom: bt)
        }
    }

    static func alignTabularColumnRows(_ colItems: [OcrBoxLine]) -> [ClusteredRow] {
        let baseRows = clusterBoxesIntoRows(colItems)
        guard colItems.count >= 6 else { return baseRows }

        let colMinX = colItems.map(\.left).min() ?? 0
        let colMaxX = colItems.map(\.right).max() ?? 0
        let colW = max(1, colMaxX - colMinX)
        if colW < 80 { return baseRows }

        let splitX = colMinX + colW * 0.52
        let pureValRx = try? NSRegularExpression(pattern: "^=?\\s*(?:\\d{1,3}(?:[\\s.,']\\d{3})+|\\d{1,8})\\s*$")
        func isPureValue(_ s: String) -> Bool {
            guard let rx = pureValRx else { return false }
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return rx.firstMatch(in: trimmed, range: NSRange(trimmed.startIndex..., in: trimmed)) != nil
        }

        let valueBoxes = colItems
            .filter { $0.left >= splitX && isPureValue($0.text) }
            .sorted { (($0.top + $0.bottom) * 0.5) < (($1.top + $1.bottom) * 0.5) }
        guard valueBoxes.count >= 3 else { return baseRows }

        let valueSet = Set(valueBoxes)
        let labelItems = colItems.filter { !valueSet.contains($0) }
        let labelRows = clusterBoxesIntoRows(labelItems).filter { !isPureValue($0.text) }
        guard labelRows.count >= 3 else { return baseRows }

        var diffs: [CGFloat] = []
        for i in 0..<(valueBoxes.count - 1) {
            let dy = ((valueBoxes[i + 1].top + valueBoxes[i + 1].bottom) - (valueBoxes[i].top + valueBoxes[i].bottom)) * 0.5
            if dy >= 6 && dy <= 60 { diffs.append(dy) }
        }
        diffs.sort()
        let pitchY = diffs.isEmpty ? 22 : diffs[diffs.count / 2]

        func buildPairs(shiftY: CGFloat) -> (Double, [(ClusteredRow, OcrBoxLine)]) {
            var pairs: [(ClusteredRow, OcrBoxLine)] = []
            var vStart = 0
            var score = 0.0
            let maxDist = pitchY * 0.45

            for lRow in labelRows {
                let lCy = (lRow.top + lRow.bottom) * 0.5
                var bestJ = -1
                var bestErr = CGFloat.greatestFiniteMagnitude
                for j in vStart..<valueBoxes.count {
                    let vCy = (valueBoxes[j].top + valueBoxes[j].bottom) * 0.5 + shiftY
                    let err = abs(lCy - vCy)
                    if err <= maxDist && err < bestErr {
                        bestErr = err
                        bestJ = j
                    } else if vCy > lCy + maxDist {
                        break
                    }
                }
                if bestJ >= 0 {
                    pairs.append((lRow, valueBoxes[bestJ]))
                    score += 10.0 - Double(bestErr / max(1, pitchY)) * 4.0
                    vStart = bestJ + 1
                }
            }

            if pairs.count >= 3 {
                if let firstIdx = labelRows.firstIndex(of: pairs.first!.0),
                   let lastIdx = labelRows.firstIndex(of: pairs.last!.0) {
                    let expected = max(1, lastIdx - firstIdx + 1)
                    score -= Double(expected - pairs.count) * 5.0
                }
                score -= Double(max(0, valueBoxes.count - pairs.count)) * 6.0
                let synth = pairs.map { "\($0.0.text) \($0.1.text)" }
                let parsed = extractCounterFromLines(synth)
                if parsed.confidence == .high {
                    score += 6.0
                } else if pairs.contains(where: { isTotalOrPrintedLine($0.0.text) }) {
                    score -= 25.0
                }
            }
            return (score, pairs)
        }

        let maxShift = min(24, pitchY * 0.90)
        var bestScore = -Double.infinity
        var bestPairs: [(ClusteredRow, OcrBoxLine)] = []
        var bestShift: CGFloat = 0

        var s = -maxShift
        while s <= maxShift + 0.1 {
            let (sc, pr) = buildPairs(shiftY: s)
            if sc > bestScore {
                bestScore = sc
                bestPairs = pr
                bestShift = s
            }
            s += 2
        }

        let (zeroScore, zeroPairs) = buildPairs(shiftY: 0)
        if abs(bestShift) < 2 && zeroPairs.count >= bestPairs.count { return baseRows }
        if bestPairs.count < 3 || bestScore <= zeroScore + 1.5 { return baseRows }

        var pairedByRow: [ClusteredRow: OcrBoxLine] = [:]
        var usedVals = Set<OcrBoxLine>()
        for (l, v) in bestPairs {
            pairedByRow[l] = v
            usedVals.insert(v)
        }

        var out: [ClusteredRow] = []
        for lRow in labelRows {
            if let v = pairedByRow[lRow] {
                out.append(ClusteredRow(
                    text: "\(lRow.text) \(v.text)",
                    left: min(lRow.left, v.left),
                    top: min(lRow.top, v.top),
                    right: max(lRow.right, v.right),
                    bottom: max(lRow.bottom, v.bottom)
                ))
            } else {
                out.append(lRow)
            }
        }
        for v in valueBoxes where !usedVals.contains(v) {
            out.append(ClusteredRow(text: v.text, left: v.left, top: v.top, right: v.right, bottom: v.bottom))
        }
        return out.sorted { (($0.top + $0.bottom) * 0.5) < (($1.top + $1.bottom) * 0.5) }
    }

    static func evaluateBoxSets(_ items: [OcrBoxLine], imageWidth: CGFloat, imageHeight: CGFloat) -> (CounterParseResult, SerialScanResult?, NormalizedCounterRect?) {
        let valid = items.filter { !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
        guard !valid.isEmpty else {
            return (CounterParseResult(value: nil, confidence: .none, matchedLine: nil, matchedRowIndex: nil), nil, nil)
        }

        let minLeft = valid.map(\.left).min() ?? 0
        let maxRight = valid.map(\.right).max() ?? 0
        let spanW = maxRight - minLeft
        let avgW = valid.reduce(CGFloat(0)) { $0 + max(1, $1.right - $1.left) } / CGFloat(valid.count)

        var columnRows: [ClusteredRow] = []
        if valid.count >= 4 && spanW >= 180 && avgW <= spanW * 0.54 {
            let loBound = minLeft + spanW * 0.34
            let hiBound = minLeft + spanW * 0.66
            var bestSplit: CGFloat?
            var bestScore = -1
            var x = loBound
            while x <= hiBound {
                let crossing = valid.filter { $0.left < x && $0.right > x }.count
                if crossing == 0 {
                    let leftItems = valid.filter { $0.right <= x }
                    let rightItems = valid.filter { $0.left >= x }
                    let leftHasAlpha = leftItems.contains { $0.text.filter(\.isLetter).count >= 3 }
                    let rightHasAlpha = rightItems.contains { $0.text.filter(\.isLetter).count >= 3 }
                    if leftHasAlpha && rightHasAlpha {
                        let sc = min(leftItems.count, rightItems.count)
                        if sc > bestScore {
                            bestScore = sc
                            bestSplit = x
                        }
                    }
                }
                x += 6
            }
            if let splitX = bestSplit, bestScore >= 2 {
                columnRows = alignTabularColumnRows(valid.filter { $0.right <= splitX }) +
                    alignTabularColumnRows(valid.filter { $0.left >= splitX })
            }
        }

        let alignedFull = alignTabularColumnRows(valid)
        let rawRows = clusterBoxesIntoRows(valid)
        let rowSets = [columnRows, alignedFull, rawRows].filter { !$0.isEmpty }

        var matchedCounter = CounterParseResult(value: nil, confidence: .none, matchedLine: nil, matchedRowIndex: nil)
        var matchedRowBox: ClusteredRow?
        for rows in rowSets {
            let parsed = extractCounterFromLines(rows.map(\.text))
            if parsed.confidence == .high {
                matchedCounter = parsed
                if let idx = parsed.matchedRowIndex, rows.indices.contains(idx) {
                    matchedRowBox = rows[idx]
                }
                break
            }
            if matchedCounter.confidence == .none && parsed.confidence == .medium {
                matchedCounter = parsed
                if let idx = parsed.matchedRowIndex, rows.indices.contains(idx) {
                    matchedRowBox = rows[idx]
                }
            }
        }

        var normRect: NormalizedCounterRect?
        if let row = matchedRowBox, imageWidth > 0, imageHeight > 0 {
            let padX = imageWidth * 0.015
            let padY = imageHeight * 0.008
            let l = max(0, min(0.96, (row.left - padX) / imageWidth))
            let t = max(0, min(0.96, (row.top - padY) / imageHeight))
            let r = max(l + 0.04, min(1, (row.right + padX) / imageWidth))
            let b = max(t + 0.03, min(1, (row.bottom + padY) / imageHeight))
            normRect = NormalizedCounterRect(left: l, top: t, right: r, bottom: b)
        }

        var foundSerial: SerialScanResult?
        for rows in rowSets {
            if let s = EquipmentScanParser.extractLabeledSerialFromOcrLines(rows.map(\.text)) {
                foundSerial = s
                break
            }
        }
        return (matchedCounter, foundSerial, normRect)
    }
}

enum AvrVisionRecognizer {
    static func recognizeAvrDocument(image: UIImage) async -> (counter: CounterParseResult, serial: SerialScanResult?, roi: NormalizedCounterRect?) {
        guard let cgImage = image.cgImage else {
            return (CounterParseResult(value: nil, confidence: .none, matchedLine: nil, matchedRowIndex: nil), nil, nil)
        }
        let boxes = await runVisionTextRecognition(cgImage: cgImage, orientation: cgImagePropertyOrientation(from: image.imageOrientation))
        return AvrCounterParser.evaluateBoxSets(boxes, imageWidth: CGFloat(cgImage.width), imageHeight: CGFloat(cgImage.height))
    }

    static func recognizeDigitsInCropRect(image: UIImage, normalizedRect: CGRect) async -> String? {
        guard let cgImage = image.cgImage else { return nil }
        let w = CGFloat(cgImage.width)
        let h = CGFloat(cgImage.height)
        let pixelRect = CGRect(
            x: max(0, normalizedRect.origin.x * w),
            y: max(0, normalizedRect.origin.y * h),
            width: max(16, normalizedRect.size.width * w),
            height: max(16, normalizedRect.size.height * h)
        ).intersection(CGRect(x: 0, y: 0, width: w, height: h))
        guard let cropped = cgImage.cropping(to: pixelRect) else { return nil }
        let boxes = await runVisionTextRecognition(cgImage: cropped, orientation: .up)
        let rows = AvrCounterParser.clusterBoxesIntoRows(boxes).map(\.text)
        let structured = AvrCounterParser.extractCounterFromLines(rows)
        if let v = structured.value { return v }
        let joined = rows.joined(separator: " ")
        if let rx = try? NSRegularExpression(pattern: "\\b(\\d{1,3}(?:[\\s.]\\d{3})+|\\d{1,9})\\b") {
            let matches = rx.matches(in: joined, range: NSRange(joined.startIndex..., in: joined))
            let candidates = matches
                .map { (joined as NSString).substring(with: $0.range(at: 1)).filter { $0.isASCII && $0.isNumber } }
                .filter { $0.count >= 1 && $0.count <= 9 }
            return candidates.max { (Int($0) ?? 0) < (Int($1) ?? 0) }
        }
        return nil
    }

    static func runVisionTextRecognition(cgImage: CGImage, orientation: CGImagePropertyOrientation) async -> [OcrBoxLine] {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let w = CGFloat(cgImage.width)
                let h = CGFloat(cgImage.height)
                var collected: [OcrBoxLine] = []
                let request = VNRecognizeTextRequest { req, _ in
                    guard let obs = req.results as? [VNRecognizedTextObservation] else { return }
                    for item in obs {
                        guard let topCand = item.topCandidates(1).first else { continue }
                        let bb = item.boundingBox
                        let box = OcrBoxLine(
                            text: topCand.string,
                            left: bb.minX * w,
                            top: (1.0 - bb.maxY) * h,
                            right: bb.maxX * w,
                            bottom: (1.0 - bb.minY) * h
                        )
                        collected.append(box)
                    }
                }
                request.recognitionLevel = .accurate
                request.recognitionLanguages = ["ru-RU", "en-US"]
                request.usesLanguageCorrection = false

                let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation)
                try? handler.perform([request])
                continuation.resume(returning: collected)
            }
        }
    }

    static func cgImagePropertyOrientation(from uiOrientation: UIImage.Orientation) -> CGImagePropertyOrientation {
        switch uiOrientation {
        case .up: return .up
        case .down: return .down
        case .left: return .left
        case .right: return .right
        case .upMirrored: return .upMirrored
        case .downMirrored: return .downMirrored
        case .leftMirrored: return .leftMirrored
        case .rightMirrored: return .rightMirrored
        @unknown default: return .up
        }
    }
}
