import SwiftUI

enum AppTheme {
    // Deep obsidian backgrounds
    static let background = Color(hex: 0x0A0B0C)
    static let surface = Color(hex: 0x16181A)
    static let surfaceElevated = Color(hex: 0x22262A)

    // Brand neon mint-green accent
    static let accent = Color(hex: 0x00E5A3)
    static let accentDarkTint = Color(hex: 0x0D2B24)

    // High-contrast dark ink for text/icons rendered on top of `accent`
    static let onAccentText = Color(hex: 0x061310)

    // Typography colors
    static let textPrimary = Color.white
    static let textSecondary = Color(hex: 0x9BA3A8)
    static let hairline = Color.white.opacity(0.08)
}

extension Color {
    init(hex: UInt, alpha: Double = 1.0) {
        self.init(
            .sRGB,
            red: Double((hex >> 16) & 0xFF) / 255.0,
            green: Double((hex >> 8) & 0xFF) / 255.0,
            blue: Double(hex & 0xFF) / 255.0,
            opacity: alpha
        )
    }
}

extension View {
    /// Guarantees single-line buttons and chips never wrap into 2 lines.
    func singleLineFit() -> some View {
        self
            .lineLimit(1)
            .minimumScaleFactor(0.85)
    }
}
