import AppKit
import Observation
import SwiftUI

/// 阅读配色。浅色、深色外观各选一款，系统切换深浅色时自动换过去。
/// 白色、深色就是原来的样子（系统颜色、侧栏毛玻璃）；其余几款整个窗口统一色调，
/// 页面里的颜色写在 reader.css 的 `[data-theme]` 里，底色要和这里的 background 保持一致。
enum ReaderTheme: String, CaseIterable, Identifiable {
    case light, paper, green
    case dark, night, forest

    var id: String { rawValue }

    static let lightThemes: [ReaderTheme] = [.light, .paper, .green]
    static let darkThemes: [ReaderTheme] = [.dark, .night, .forest]

    var title: String {
        switch self {
        case .light: "白色"
        case .paper: "米黄"
        case .green: "豆沙绿"
        case .dark: "深色"
        case .night: "暖深色"
        case .forest: "墨绿"
        }
    }

    var isDark: Bool { Self.darkThemes.contains(self) }

    /// 是否为默认配色：沿用系统颜色，不给窗口染色
    var isSystem: Bool { self == .light || self == .dark }

    /// 正文区的底色
    var background: NSColor {
        switch self {
        case .light, .dark: .textBackgroundColor
        case .paper: NSColor(hex: 0xF4ECD8)
        case .green: NSColor(hex: 0xCCE8CF)
        case .night: NSColor(hex: 0x2B2621)
        case .forest: NSColor(hex: 0x1E2A24)
        }
    }

    /// 左右边栏的底色，比正文稍深一点区分层次；默认配色为 nil，保留系统毛玻璃
    var chrome: NSColor? {
        switch self {
        case .light, .dark: nil
        case .paper: NSColor(hex: 0xEAE0C8)
        case .green: NSColor(hex: 0xC0DDC4)
        case .night: NSColor(hex: 0x24201C)
        case .forest: NSColor(hex: 0x19231E)
        }
    }

    /// 选择面板里色块的底色和文字色
    var swatch: (background: Color, text: Color) {
        switch self {
        case .light: (Color(hex: 0xFFFFFF), Color(hex: 0x1D1D1F))
        case .paper: (Color(hex: 0xF4ECD8), Color(hex: 0x3D3224))
        case .green: (Color(hex: 0xCCE8CF), Color(hex: 0x213528))
        case .dark: (Color(hex: 0x1E1E1E), Color(hex: 0xE8E8ED))
        case .night: (Color(hex: 0x2B2621), Color(hex: 0xD6C9B4))
        case .forest: (Color(hex: 0x1E2A24), Color(hex: 0xC8D6C9))
        }
    }
}

/// 当前选中的配色，对所有窗口生效并保存在偏好设置里
@MainActor @Observable
final class ThemeSettings {
    static let shared = ThemeSettings()

    private(set) var light: ReaderTheme
    private(set) var dark: ReaderTheme

    private init() {
        let defaults = UserDefaults.standard
        light = defaults.string(forKey: "lightTheme").flatMap(ReaderTheme.init).flatMap { $0.isDark ? nil : $0 } ?? .light
        dark = defaults.string(forKey: "darkTheme").flatMap(ReaderTheme.init).flatMap { $0.isDark ? $0 : nil } ?? .dark
    }

    /// 按外观取配色：深色外观用 dark 里选的那款，否则用 light 里的
    func theme(dark isDark: Bool) -> ReaderTheme { isDark ? dark : light }

    func theme(for appearance: NSAppearance) -> ReaderTheme {
        theme(dark: appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua)
    }

    func isSelected(_ theme: ReaderTheme) -> Bool { theme.isDark ? dark == theme : light == theme }

    /// 选中一款：浅色的替换浅色外观下的配色，深色的替换深色外观下的
    func select(_ theme: ReaderTheme) {
        guard !isSelected(theme) else { return }
        if theme.isDark {
            dark = theme
            UserDefaults.standard.set(theme.rawValue, forKey: "darkTheme")
        } else {
            light = theme
            UserDefaults.standard.set(theme.rawValue, forKey: "lightTheme")
        }
        NotificationCenter.default.post(name: .readerThemeDidChange, object: nil)
    }
}

extension NSColor {
    convenience init(hex: UInt32) {
        self.init(srgbRed: CGFloat(hex >> 16 & 0xFF) / 255, green: CGFloat(hex >> 8 & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}

extension Color {
    init(hex: UInt32) { self.init(nsColor: NSColor(hex: hex)) }
}

extension View {
    /// 护眼配色下给边栏铺上纯色底；默认配色保留系统毛玻璃
    func themedSidebar() -> some View { modifier(ThemedSidebar()) }
}

private struct ThemedSidebar: ViewModifier {
    @Environment(\.colorScheme) private var colorScheme

    func body(content: Content) -> some View {
        let chrome = ThemeSettings.shared.theme(dark: colorScheme == .dark).chrome
        content
            .scrollContentBackground(chrome == nil ? .automatic : .hidden)
            .background(chrome.map { Color(nsColor: $0) } ?? .clear)
    }
}
