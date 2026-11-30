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
    override func draw(_ dirtyRect: NSRect) {
        let arrow = NSBezierPath()
        arrow.move(to: tip)
        for (x, y): (CGFloat, CGFloat) in [(4,24), (10,16), (20,18)] {
            arrow.line(to: NSPoint(x: tip.x + dx*x, y: tip.y + dy*y))
        }
        arrow.close()
        NSColor(calibratedRed: 0, green: 0.36, blue: 0.32, alpha: 1).setFill()
        arrow.fill()
        NSColor.white.setStroke()
        arrow.lineWidth = 2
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
    badge.font = .boldSystemFont(ofSize: 12)
    badge.textColor = .white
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
    tag.layer?.backgroundColor = NSColor(calibratedRed: 0.0, green: 0.34, blue: 0.31, alpha: 1).cgColor
    tag.layer?.cornerRadius = 5
    badge.setFrameOrigin(NSPoint(x: 7, y: 2))
    tag.addSubview(badge)
    content.addSubview(tag)
    panel.contentView = content
    panel.orderFrontRegardless()
    panel.displayIfNeeded()
    return panel
}
