import AppKit

// Non-activating panels may still become the keyboard recipient while another app stays frontmost.
class AgentPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
// Quartz window coordinates have their origin at the top of the primary display.
@MainActor func windowCursorPoint(_ frame: CGRect) -> CGPoint {
    CGPoint(x: frame.minX + min(36, frame.width / 2), y: frame.minY + min(62, frame.height / 2))
}

/// The cursor's panel remembers where its tip is on screen, so the next cue can glide from there.
final class CursorPanel: AgentPanel {
    var screenTip: NSPoint?
}

final class AgentPointerView: NSView {
    var tip = NSPoint.zero
    var dx: CGFloat = 1
    var dy: CGFloat = -1
    override var isFlipped: Bool { false }
    // The rounded arrow from the design file, in a 24×26 box whose hotspot is (3, 3), y down,
    // drawn at 82% of its height so it reads closer to a system pointer.
    override func draw(_ dirtyRect: NSRect) {
        func at(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: tip.x + dx*(x-3), y: tip.y + dy*(y-3)*0.82) }
        let arrow = NSBezierPath()
        arrow.move(to: at(4.3, 4.6))
        arrow.curve(to: at(6.4, 3.1), controlPoint1: at(3.9, 2.9), controlPoint2: at(5.2, 2.2))
        arrow.line(to: at(18.9, 12.6))
        arrow.curve(to: at(18.1, 15.6), controlPoint1: at(20.5, 13.8), controlPoint2: at(19.9, 15.4))
        arrow.line(to: at(14.2, 16.1))
        arrow.curve(to: at(12.5, 17.3), controlPoint1: at(13.4, 16.2), controlPoint2: at(12.9, 16.6))
        arrow.line(to: at(10.4, 21))
        arrow.curve(to: at(7.6, 20.6), controlPoint1: at(9.4, 22.8), controlPoint2: at(7.9, 22.4))
        arrow.close()
        arrow.lineWidth = 1.5
        arrow.lineJoinStyle = .round
        // A soft Formicand-orange glow around the finished arrow, as the extension's second drop-shadow.
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.saveGState()
        // Blur is in device pixels; 14 at 0.7 matches the page's 6px CSS glow on a 2x display.
        context.setShadow(offset: .zero, blur: 14,
                          color: NSColor(calibratedRed: 1, green: 101.0 / 255, blue: 37.0 / 255, alpha: 0.7).cgColor)
        context.beginTransparencyLayer(auxiliaryInfo: nil)
        NSGraphicsContext.saveGraphicsState()
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(white: 0, alpha: 0.25)
        shadow.shadowOffset = NSSize(width: 0, height: -2)
        shadow.shadowBlurRadius = 6
        shadow.set()
        NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.55).setFill()
        arrow.fill()
        NSGraphicsContext.restoreGraphicsState()
        NSColor(white: 1, alpha: 0.9).setStroke()
        arrow.stroke()
        context.endTransparencyLayer()
        context.restoreGState()
    }
}

/// Room around the tip for the click ring (40pt across) and the arrow's shadow.
private let cursorMargin: CGFloat = 22

/// Shows the Agent cursor at a Quartz point. An empty label marks a click: the tag
/// hides and a ring fades out where the cursor lands. A reused panel glides there.
@MainActor func showAgentCursor(at point: CGPoint, label: String = "Agent", reusing current: NSPanel? = nil) -> NSPanel? {
    guard let primary = NSScreen.screens.first else { return nil }
    let tip = NSPoint(x: point.x, y: primary.frame.maxY - point.y)
    let screen = NSScreen.screens.first { $0.frame.contains(tip) } ?? NSScreen.main ?? primary
    let area = screen.frame
    let badge = NSTextField(labelWithString: label)
    badge.font = .systemFont(ofSize: 11, weight: .semibold)
    badge.textColor = NSColor(white: 1, alpha: 0.95)
    badge.sizeToFit()
    let tagWidth = label.isEmpty ? 0 : badge.frame.width + 18
    let width = cursorMargin + max(24, label.isEmpty ? 0 : 15 + tagWidth) + 6
    let height = cursorMargin + max(26, label.isEmpty ? 0 : 37) + 8
    let anchor = NSPoint(x: min(max(tip.x, area.minX), area.maxX - 1), y: min(max(tip.y, area.minY), area.maxY - 1))
    let left = anchor.x + width - cursorMargin > area.maxX
    let up = anchor.y - (height - cursorMargin) < area.minY
    let localTip = NSPoint(x: left ? width - cursorMargin : cursorMargin, y: up ? cursorMargin : height - cursorMargin)
    func frame(at point: NSPoint) -> NSRect {
        NSRect(x: (point.x - localTip.x).rounded(), y: (point.y - localTip.y).rounded(), width: width, height: height)
    }
    let panel = (current as? CursorPanel) ?? CursorPanel(contentRect: frame(at: anchor), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.hasShadow = false
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.level = .statusBar
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    let content = AgentPointerView(frame: NSRect(x: 0, y: 0, width: width, height: height))
    content.wantsLayer = true
    content.tip = localTip
    content.dx = left ? -1 : 1
    content.dy = up ? 1 : -1
    if !label.isEmpty {
        let tagX = localTip.x + (left ? -15 - tagWidth : 15)
        let tagY = up ? localTip.y + 17 : localTip.y - 17 - 20
        let tag = NSVisualEffectView(frame: NSRect(x: tagX, y: tagY, width: tagWidth, height: 20))
        tag.material = .hudWindow
        tag.blendingMode = .behindWindow
        tag.state = .active
        tag.appearance = NSAppearance(named: .darkAqua)
        tag.wantsLayer = true
        tag.layer?.cornerRadius = 10
        tag.layer?.masksToBounds = true
        tag.layer?.borderWidth = 1
        // One dark tone with a white outline: sampling the screen for a tone would open a second
        // ScreenCaptureKit client, and macOS then stalls the window capture of the same app.
        tag.layer?.backgroundColor = NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.3).cgColor
        tag.layer?.borderColor = NSColor(white: 1, alpha: 0.22).cgColor
        badge.setFrameOrigin(NSPoint(x: 9, y: (20 - badge.frame.height) / 2))
        tag.addSubview(badge)
        content.addSubview(tag)
    }
    let target = frame(at: anchor)
    let from = panel.isVisible ? panel.screenTip : nil
    panel.contentView = content
    panel.title = label
    panel.screenTip = anchor
    /// A click dips the arrow about its tip like a pressed mouse, then a ring spreads from the tip.
    func click() {
        // A later cue may have replaced this drawing while the cursor was still gliding.
        guard label.isEmpty, panel.contentView === content, let layer = content.layer else { return }
        let pivot = CGPoint(x: layer.anchorPoint.x * layer.bounds.width, y: layer.anchorPoint.y * layer.bounds.height)
        var pressed = CATransform3DMakeTranslation(localTip.x - pivot.x, localTip.y - pivot.y, 0)
        pressed = CATransform3DScale(pressed, 0.8, 0.8, 1)
        pressed = CATransform3DTranslate(pressed, pivot.x - localTip.x, pivot.y - localTip.y, 0)
        let press = CAKeyframeAnimation(keyPath: "transform")
        press.values = [CATransform3DIdentity, pressed, CATransform3DIdentity].map { NSValue(caTransform3D: $0) }
        press.keyTimes = [0, 0.4, 1]
        press.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeInEaseOut)]
        press.duration = 0.22
        layer.add(press, forKey: "press")
        // Formicand orange reads on both light and dark content.
        let ink = NSColor(calibratedRed: 1, green: 101.0 / 255, blue: 37.0 / 255, alpha: 1)
        let circle = CAShapeLayer()
        circle.frame = NSRect(x: localTip.x - 20, y: localTip.y - 20, width: 40, height: 40)
        circle.path = CGPath(ellipseIn: CGRect(x: 1, y: 1, width: 38, height: 38), transform: nil)
        circle.fillColor = ink.withAlphaComponent(0.22).cgColor
        circle.strokeColor = ink.withAlphaComponent(0.9).cgColor
        circle.lineWidth = 2
        circle.opacity = 0
        layer.insertSublayer(circle, at: 0)
        let grow = CABasicAnimation(keyPath: "transform.scale")
        grow.fromValue = 0.3
        grow.toValue = 1
        let fade = CAKeyframeAnimation(keyPath: "opacity")
        fade.values = [1, 1, 0]
        fade.keyTimes = [0, 0.4, 1]
        let group = CAAnimationGroup()
        group.animations = [grow, fade]
        // The ring starts at the bottom of the dip, as the button would register the click.
        group.beginTime = layer.convertTime(CACurrentMediaTime(), from: nil) + 0.09
        group.duration = 0.6
        group.timingFunction = CAMediaTimingFunction(name: .easeOut)
        circle.add(group, forKey: "click")
    }
    if let from, hypot(from.x - anchor.x, from.y - anchor.y) > 1 {
        // Start the new drawing where the old tip was, then glide to the new point.
        panel.setFrame(frame(at: from), display: true)
        let distance = hypot(from.x - anchor.x, from.y - anchor.y)
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = min(0.45, max(0.18, Double(distance) / 1600))
            context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().setFrame(target, display: true)
        }, completionHandler: { MainActor.assumeIsolated { click() } })
    } else {
        panel.setFrame(target, display: true)
        click()
    }
    panel.orderFrontRegardless()
    return panel
}
