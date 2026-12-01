import AppKit

// Non-activating panels may still become the keyboard recipient while another app stays frontmost.
final class AgentPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}
// Quartz window coordinates have their origin at the top of the primary display.
@MainActor func windowCursorPoint(_ frame: CGRect) -> CGPoint {
    CGPoint(x: frame.minX + min(36, frame.width / 2), y: frame.minY + min(62, frame.height / 2))
}

final class AgentPointerView: NSView {
    var tip = NSPoint.zero
    var dx: CGFloat = 1
    var dy: CGFloat = -1
    // The rounded arrow from the design file, in a 24×26 box whose hotspot is (3, 3), y down.
    override func draw(_ dirtyRect: NSRect) {
        func at(_ x: CGFloat, _ y: CGFloat) -> NSPoint { NSPoint(x: tip.x + dx*(x-3), y: tip.y + dy*(y-3)) }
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
        NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.55).setFill()
        arrow.fill()
        NSColor(white: 1, alpha: 0.9).setStroke()
        arrow.lineWidth = 1.5
        arrow.lineJoinStyle = .round
        arrow.stroke()
    }
}

@MainActor func showAgentCursor(at point: CGPoint, label: String = "Agent", reusing current: NSPanel? = nil) -> NSPanel? {
    guard let primary = NSScreen.screens.first else { return nil }
    let tip = NSPoint(x: point.x, y: primary.frame.maxY - point.y)
    let screen = NSScreen.screens.first { $0.frame.contains(tip) } ?? NSScreen.main ?? primary
    let area = screen.frame
    let badge = NSTextField(labelWithString: label)
    badge.font = .systemFont(ofSize: 11, weight: .semibold)
    badge.textColor = NSColor(white: 1, alpha: 0.95)
    badge.sizeToFit()
    let width = badge.frame.width + 37
    let height: CGFloat = 40
    let anchor = NSPoint(x: min(max(tip.x, area.minX), area.maxX - 1), y: min(max(tip.y, area.minY), area.maxY - 1))
    let left = anchor.x + width > area.maxX
    let up = anchor.y - height < area.minY
    let origin = NSPoint(x: anchor.x - (left ? width - 2 : 2), y: anchor.y - (up ? 2 : height - 2))
    let rect = NSRect(origin: origin, size: NSSize(width: width, height: height))
    let localTip = NSPoint(x: anchor.x-origin.x, y: anchor.y-origin.y)
    if let current, current.title == label, let pointer = current.contentView as? AgentPointerView,
       pointer.tip == localTip, pointer.dx == (left ? -1 : 1), pointer.dy == (up ? 1 : -1) {
        if current.frame.origin != rect.origin { current.setFrameOrigin(rect.origin) }
        return current
    }
    let panel = current ?? AgentPanel(contentRect: rect, styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
    panel.setFrame(rect, display: false)
    panel.title = label
    panel.isOpaque = false
    panel.backgroundColor = .clear
    panel.ignoresMouseEvents = true
    panel.hidesOnDeactivate = false
    panel.level = .statusBar
    panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    let content = AgentPointerView(frame: NSRect(origin: .zero, size: rect.size))
    content.tip = localTip
    content.dx = left ? -1 : 1
    content.dy = up ? 1 : -1
    let tag = NSView(frame: NSRect(x: left ? 1 : 18, y: up ? height - 21 : 1, width: width - 19, height: 20))
    tag.wantsLayer = true
    tag.layer?.backgroundColor = NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.45).cgColor
    tag.layer?.borderColor = NSColor(white: 1, alpha: 0.22).cgColor
    tag.layer?.borderWidth = 1
    tag.layer?.cornerRadius = 10
    badge.setFrameOrigin(NSPoint(x: 9, y: (20 - badge.frame.height) / 2))
    tag.addSubview(badge)
    content.addSubview(tag)
    panel.contentView = content
    panel.orderFrontRegardless()
    panel.displayIfNeeded()
    return panel
}
