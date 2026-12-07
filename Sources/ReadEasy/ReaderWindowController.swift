import AppKit
import SwiftUI

@MainActor
final class ReaderWindowController: NSWindowController, NSWindowDelegate, NSMenuItemValidation {
    let model = ReaderModel()
    private var themeObserver: NSObjectProtocol?
    private var appearanceObservation: NSKeyValueObservation?
    private var doubleClickMonitor: Any?
    private var swallowMouseUp = false
    /// 放大前的窗口大小，保存时用它代替放大后的大小
    private var unzoomedFrame: NSRect?

    init() {
        let hosting = NSHostingController(rootView: ReaderRootView(model: model))
        hosting.sceneBridgingOptions = [.toolbars]
        hosting.sizingOptions = [.minSize]

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1080, height: 760),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered, defer: false)
        window.contentViewController = hosting
        window.setContentSize(NSSize(width: 1080, height: 760))
        window.toolbarStyle = .unified
        window.tabbingMode = .preferred
        window.tabbingIdentifier = "ReadEasy.reader"
        window.isReleasedWhenClosed = false
        window.title = "ReadEasy"

        super.init(window: window)
        window.delegate = self
        model.onDocumentChange = { [weak self] in self?.syncWindow() }
        model.openElsewhere = { [weak self] url in AppDelegate.shared.open(url, host: self) }

        applyTheme()
        themeObserver = NotificationCenter.default.addObserver(
            forName: .readerThemeDidChange, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.applyTheme() }
        }
        appearanceObservation = window.observe(\.effectiveAppearance) { [weak self] _, _ in
            DispatchQueue.main.async { self?.applyTheme() }
        }
        doubleClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { [weak self] event in
            let swallow = MainActor.assumeIsolated { self?.swallowsTitlebarDoubleClick(event) ?? false }
            return swallow ? nil : event
        }
    }

    deinit {
        themeObserver.map(NotificationCenter.default.removeObserver)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError() }

    private func syncWindow() {
        guard let window else { return }
        if let file = model.currentFile {
            window.title = file.lastPathComponent
            window.representedURL = file
            let dir = file.deletingLastPathComponent()
            if let root = model.rootFolder {
                let parent = root.deletingLastPathComponent().path
                window.subtitle = String(dir.path.dropFirst(parent.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            } else {
                window.subtitle = dir.tildePath
            }
        } else if let root = model.rootFolder {
            window.title = root.lastPathComponent
            window.representedURL = root
            window.subtitle = root.deletingLastPathComponent().tildePath
        } else {
            window.title = "ReadEasy"
            window.representedURL = nil
            window.subtitle = ""
        }
    }

    /// 护眼配色下标题栏变透明，透出下面文档区的底色，整个窗口一个色调；默认配色保持系统样式
    private func applyTheme() {
        guard let window else { return }
        let theme = ThemeSettings.shared.theme(for: window.effectiveAppearance)
        window.titlebarAppearsTransparent = !theme.isSystem
        window.backgroundColor = theme.chrome ?? .windowBackgroundColor
    }

    /// 系统的「双击标题栏」在这个窗口里基本不起作用：工具栏空白处双击没反应，
    /// 标题栏下面铺着的 SwiftUI 内容（边栏、大纲、欢迎页）上双击也没反应。这里统一接管：
    /// 标题栏高度内、点在能拖动窗口的空白处（按钮不算）双击，按「系统设置 → 桌面与程序坞」里选的动作
    /// 缩放或最小化，并吞掉这次按下和抬起（返回 true），免得系统在它能处理的地方再缩放一次。
    private func swallowsTitlebarDoubleClick(_ event: NSEvent) -> Bool {
        guard let window, event.window === window else { return false }
        if event.type == .leftMouseUp {
            defer { swallowMouseUp = false }
            return swallowMouseUp
        }
        let point = event.locationInWindow
        guard event.clickCount == 2, !window.styleMask.contains(.fullScreen),
              point.y >= window.contentLayoutRect.maxY,
              let frameView = window.contentView?.superview,
              frameView.hitTest(point)?.mouseDownCanMoveWindow == true else { return false }
        switch UserDefaults.standard.string(forKey: "AppleActionOnDoubleClick") {
        case "Minimize": window.performMiniaturize(nil)
        case "None": return false
        default: window.performZoom(nil)  // 缩放、填充都按缩放处理
        }
        swallowMouseUp = true
        return true
    }

    // MARK: NSWindowDelegate

    func windowWillClose(_ notification: Notification) {
        doubleClickMonitor.map(NSEvent.removeMonitor)
        doubleClickMonitor = nil
        model.teardown()
        AppDelegate.shared.controllerDidClose(self)
    }

    func windowShouldZoom(_ window: NSWindow, toFrame newFrame: NSRect) -> Bool {
        if !window.isZoomed { unzoomedFrame = window.frame }
        return true
    }

    func windowDidResize(_ notification: Notification) { saveFrame() }
    func windowDidMove(_ notification: Notification) { saveFrame() }

    /// 放大时记下放大前的大小，否则下次启动窗口一打开就是放大后的大小，双击缩不回去
    private func saveFrame() {
        guard let window, !window.styleMask.contains(.fullScreen) else { return }
        let zoomed = window.isZoomed
        Preferences.windowFrame = zoomed ? unzoomedFrame ?? window.frame : window.frame
        Preferences.windowZoomed = zoomed
    }

    // MARK: 菜单动作

    override func newWindowForTab(_ sender: Any?) {
        AppDelegate.shared.newTab(host: self)
    }

    @objc func readerGoBack(_ sender: Any?) { model.goBack() }
    @objc func readerGoForward(_ sender: Any?) { model.goForward() }
    @objc func readerFind(_ sender: Any?) { model.showFind() }
    @objc func readerFindNext(_ sender: Any?) { model.findStep(backwards: false) }
    @objc func readerFindPrevious(_ sender: Any?) { model.findStep(backwards: true) }
    @objc func readerQuickOpen(_ sender: Any?) { model.toggleQuickOpen() }
    @objc func readerToggleOutline(_ sender: Any?) { model.toggleInspector(.outline) }
    @objc func readerToggleNotes(_ sender: Any?) { model.toggleInspector(.notes) }
    @objc func readerAddNote(_ sender: Any?) { model.addNoteFromSelection() }
    @objc func readerToggleSidebar(_ sender: Any?) { model.toggleSidebar() }

    @objc func readerOpenInEditor(_ sender: Any?) {
        if let file = model.currentFile { ExternalEditor.open(file) }
    }

    @objc func readerRevealInFinder(_ sender: Any?) {
        if let url = model.currentFile ?? model.rootFolder {
            NSWorkspace.shared.activateFileViewerSelecting([url])
        }
    }

    @objc func readerCopyPath(_ sender: Any?) {
        guard let url = model.currentFile ?? model.rootFolder else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url.path, forType: .string)
    }

    override func cancelOperation(_ sender: Any?) {
        if model.quickOpenVisible {
            model.quickOpenVisible = false
        } else if model.viewerOpen {
            model.web.viewerClose()
        } else if model.findVisible {
            model.hideFind()
        }
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        let hasFile = model.currentFile != nil
        switch item.action {
        case #selector(readerGoBack(_:)): return model.canGoBack
        case #selector(readerGoForward(_:)): return model.canGoForward
        case #selector(readerFind(_:)), #selector(readerFindNext(_:)), #selector(readerFindPrevious(_:)): return hasFile
        case #selector(readerToggleOutline(_:)):
            item.title = model.showInspector && model.inspectorTab == .outline ? "隐藏大纲" : "显示大纲"
            return hasFile
        case #selector(readerToggleNotes(_:)):
            item.title = model.showInspector && model.inspectorTab == .notes ? "隐藏备注" : "显示备注"
            return hasFile
        case #selector(readerAddNote(_:)):
            return hasFile
        case #selector(readerToggleSidebar(_:)):
            item.title = model.columnVisibility == .detailOnly ? "显示边栏" : "隐藏边栏"
            return model.rootFolder != nil
        case #selector(readerOpenInEditor(_:)):
            item.title = "用 \(ExternalEditor.appName) 打开"
            return hasFile
        case #selector(readerRevealInFinder(_:)), #selector(readerCopyPath(_:)):
            return !model.isEmpty
        default:
            return true
        }
    }
}
