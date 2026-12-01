import AppKit

/// Clicks reach the island while another app stays frontmost.
private final class IslandPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class IslandButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

private final class IslandView: NSView {
    var hover: ((Bool) -> Void)?
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hover?(true) }
    override func mouseExited(with event: NSEvent) { hover?(false) }
}

/// The notch below which the camera sits, in screen coordinates. Nil on screens without one.
@MainActor private func notch(of screen: NSScreen) -> NSRect? {
    guard screen.safeAreaInsets.top > 0, let left = screen.auxiliaryTopLeftArea,
          let right = screen.auxiliaryTopRightArea, right.minX > left.maxX else { return nil }
    let height = screen.safeAreaInsets.top
    return NSRect(x: left.maxX, y: screen.frame.maxY - height, width: right.minX - left.maxX, height: height)
}

/// Says which app the Agent is using. On a screen with a notch it grows out of
/// the notch and opens on hover; elsewhere it is a small pill under the menu bar.
/// Its one button stops the current round, like the Windows desktop pill.
@MainActor final class Island {
    private let panel: NSPanel
    private let view = IslandView()
    private var application = ""
    private var observing = false
    private(set) var paused = false
    private var open = false
    private var screen: NSScreen?
    private let stop: () -> Void
    private static let wing: CGFloat = 66
    private static let row: CGFloat = 40

    init(stop: @escaping () -> Void) {
        self.stop = stop
        panel = IslandPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = false
        panel.hidesOnDeactivate = false
        panel.isReleasedWhenClosed = false
        // Above the menu bar, so the island can sit in the notch.
        panel.level = NSWindow.Level(rawValue: NSWindow.Level.mainMenu.rawValue + 2)
        panel.collectionBehavior = [.canJoinAllSpaces, .stationary, .fullScreenAuxiliary, .ignoresCycle]
        panel.sharingType = .none
        panel.contentView = view
        view.hover = { [weak self] inside in
            guard let self, notch(of: self.screen ?? NSScreen.main ?? NSScreen.screens[0]) != nil else { return }
            self.open = inside || self.paused
            self.render(animated: true)
        }
    }

    func show(application: String, observing: Bool) {
        self.application = application
        self.observing = observing
        render(animated: false)
        panel.orderFrontRegardless()
    }

    /// Follows the Agent to the screen it works on.
    func follow(_ point: NSPoint) {
        guard let next = NSScreen.screens.first(where: { $0.frame.contains(point) }), next != screen else { return }
        screen = next
        if panel.isVisible { render(animated: false) }
    }

    func markPaused() {
        paused = true
        open = true
        render(animated: true)
    }

    func close() { panel.orderOut(nil) }

    private func label(_ text: String, size: CGFloat = 12, weight: NSFont.Weight = .semibold, alpha: CGFloat = 0.95) -> NSTextField {
        let field = NSTextField(labelWithString: text)
        field.font = .systemFont(ofSize: size, weight: weight)
        field.textColor = NSColor(white: 1, alpha: alpha)
        field.lineBreakMode = .byTruncatingTail
        field.sizeToFit()
        return field
    }
    private func dot() -> NSView {
        let dot = NSView(frame: NSRect(x: 0, y: 0, width: 7, height: 7))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 3.5
        dot.layer?.backgroundColor = paused
            ? NSColor(calibratedRed: 0.96, green: 0.72, blue: 0.27, alpha: 1).cgColor
            : NSColor(calibratedRed: 0.298, green: 0.765, blue: 0.541, alpha: 1).cgColor
        return dot
    }
    private func button() -> NSButton {
        let button = IslandButton(title: observing ? "停止" : "暂停", target: nil, action: nil)
        button.isBordered = false
        button.font = .systemFont(ofSize: 12, weight: .semibold)
        button.contentTintColor = NSColor(white: 1, alpha: 0.95)
        button.wantsLayer = true
        button.layer?.cornerRadius = 11
        button.layer?.backgroundColor = NSColor(white: 1, alpha: 0.16).cgColor
        button.attributedTitle = NSAttributedString(string: button.title, attributes: [
            .foregroundColor: NSColor(white: 1, alpha: 0.95), .font: NSFont.systemFont(ofSize: 12, weight: .semibold)])
        button.setFrameSize(NSSize(width: 48, height: 22))
        IslandAction.handler = { [weak self] in
            self?.markPaused()
            self?.stop()
        }
        button.target = IslandAction.shared
        button.action = #selector(IslandAction.press)
        return button
    }
    private var sentence: String {
        paused ? "已暂停，在 Formicand 里恢复" : "\(observing ? "正在观察" : "正在操作") \(application)"
    }
    private func icon() -> NSImage? {
        NSWorkspace.shared.runningApplications.first { $0.localizedName == application }?.icon
    }

    private func render(animated: Bool) {
        let screen = self.screen ?? NSScreen.main ?? NSScreen.screens[0]
        view.subviews.forEach { $0.removeFromSuperview() }
        view.wantsLayer = true
        let frame: NSRect
        if let notch = notch(of: screen) {
            let width = max(notch.width + Self.wing * 2, open ? 380 : 0)
            let height = notch.height + (open ? Self.row : 0)
            frame = NSRect(x: notch.midX - width / 2, y: screen.frame.maxY - height, width: width, height: height)
            view.frame = NSRect(origin: .zero, size: frame.size)
            view.layer?.backgroundColor = NSColor.black.cgColor
            view.layer?.cornerRadius = open ? 18 : 10
            view.layer?.maskedCorners = [.layerMinXMinYCorner, .layerMaxXMinYCorner]
            let top = height - notch.height
            let mark = dot()
            mark.setFrameOrigin(NSPoint(x: 14, y: top + (notch.height - 7) / 2))
            view.addSubview(mark)
            let state = label(paused ? "已暂停" : observing ? "观察中" : "操作中")
            state.setFrameOrigin(NSPoint(x: 27, y: top + (notch.height - state.frame.height) / 2))
            view.addSubview(state)
            let image = NSImageView(frame: NSRect(x: width - 14 - 18, y: top + (notch.height - 18) / 2, width: 18, height: 18))
            image.image = icon()
            view.addSubview(image)
            if open {
                let line = label(sentence, size: 13, weight: .medium)
                let room = width - 32 - (paused ? 0 : 60)
                line.frame = NSRect(x: 16, y: (Self.row - line.frame.height) / 2, width: min(line.frame.width, room), height: line.frame.height)
                view.addSubview(line)
                if !paused {
                    let press = button()
                    press.setFrameOrigin(NSPoint(x: width - 16 - 48, y: (Self.row - 22) / 2))
                    view.addSubview(press)
                }
            }
        } else {
            let line = label(sentence, size: 12, weight: .medium)
            line.frame.size.width = min(line.frame.width, 300)
            let width = 14 + 7 + 8 + line.frame.width + (paused ? 14 : 10 + 48 + 5)
            let height: CGFloat = 32
            frame = NSRect(x: screen.visibleFrame.midX - width / 2, y: screen.visibleFrame.maxY - 8 - height, width: width, height: height)
            view.frame = NSRect(origin: .zero, size: frame.size)
            let glass = NSVisualEffectView(frame: view.bounds)
            glass.material = .hudWindow
            glass.blendingMode = .behindWindow
            glass.state = .active
            glass.appearance = NSAppearance(named: .darkAqua)
            glass.wantsLayer = true
            glass.layer?.cornerRadius = height / 2
            glass.layer?.masksToBounds = true
            glass.layer?.borderWidth = 1
            glass.layer?.borderColor = NSColor(white: 1, alpha: 0.14).cgColor
            view.addSubview(glass)
            view.layer?.backgroundColor = .clear
            let mark = dot()
            mark.setFrameOrigin(NSPoint(x: 14, y: (height - 7) / 2))
            view.addSubview(mark)
            line.setFrameOrigin(NSPoint(x: 29, y: (height - line.frame.height) / 2))
            view.addSubview(line)
            if !paused {
                let press = button()
                press.setFrameOrigin(NSPoint(x: width - 5 - 48, y: (height - 22) / 2))
                view.addSubview(press)
            }
        }
        if animated && panel.isVisible {
            NSAnimationContext.runAnimationGroup { context in
                context.duration = 0.18
                context.timingFunction = CAMediaTimingFunction(name: .easeOut)
                panel.animator().setFrame(frame, display: true)
            }
        } else {
            panel.setFrame(frame, display: true)
        }
    }
}

/// NSButton targets must be Objective-C objects; the island itself is a plain Swift class.
private final class IslandAction: NSObject {
    static let shared = IslandAction()
    @MainActor static var handler: (() -> Void)?
    @MainActor @objc func press() { Self.handler?() }
}
