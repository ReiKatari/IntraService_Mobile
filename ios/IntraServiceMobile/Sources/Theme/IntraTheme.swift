import SwiftUI

enum IntraColors {
    static let brandBlueDeep = Color(hex: 0x1A6FB5)
    static let brandBlueMid = Color(hex: 0x2894D1)
    static let brandCyan = Color(hex: 0x38B3DF)
    static let brandPrimary = Color(hex: 0x1E7EC8)
    static let subtleBorder = Color(hex: 0xDCE7F2)

    static let emeraldSuccess = Color(hex: 0x1FA866)
    static let emeraldDeep = Color(hex: 0x137C49)
    static let emeraldTint = Color(hex: 0xE7F8EF)

    static let skyTint = Color(hex: 0xE7F3FD)
    static let skyText = Color(hex: 0x16619C)

    static let warningAmber = Color(hex: 0xD97706)
    static let warningTint = Color(hex: 0xFEF3C7)

    static let errorRed = Color(hex: 0xE5484D)
    static let errorTint = Color(hex: 0xFDECEC)

    static let backgroundIce = Color(hex: 0xF3F7FB)
    static let surfaceWhite = Color.white
    static let surfaceMuted = Color(hex: 0xF8FBFE)

    static let textPrimary = Color(hex: 0x152536)
    static let textSecondary = Color(hex: 0x52687D)
    static let textTertiary = Color(hex: 0x7D92A6)

    static let headerGradient = LinearGradient(
        colors: [brandBlueDeep, brandBlueMid, brandCyan],
        startPoint: .topLeading,
        endPoint: .bottomTrailing
    )
}

extension Color {
    init(hex: UInt32) {
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b)
    }
}

struct IntraCardModifier: ViewModifier {
    var borderColor: Color = IntraColors.subtleBorder
    var cornerRadius: CGFloat = 20

    func body(content: Content) -> some View {
        content
            .padding(16)
            .background(IntraColors.surfaceWhite)
            .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .stroke(borderColor, lineWidth: 1)
            )
    }
}

extension View {
    func intraCard(borderColor: Color = IntraColors.subtleBorder, cornerRadius: CGFloat = 20) -> some View {
        modifier(IntraCardModifier(borderColor: borderColor, cornerRadius: cornerRadius))
    }
}

struct IntraPill: View {
    let text: String
    var fg: Color = IntraColors.skyText
    var bg: Color = IntraColors.skyTint

    var body: some View {
        Text(text)
            .font(.caption.weight(.semibold))
            .foregroundColor(fg)
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(bg)
            .clipShape(Capsule())
    }
}
