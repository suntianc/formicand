import AppKit
import AVFoundation
import ScreenCaptureKit
import OSLog

private final class ChipButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// Reports the pointer entering and leaving, so the expanded screen can show its bar on hover.
private final class HoverView: NSView {
    var hover: ((Bool) -> Void)?
    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        for area in trackingAreas { removeTrackingArea(area) }
        addTrackingArea(NSTrackingArea(rect: bounds, options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self))
    }
    override func mouseEntered(with event: NSEvent) { hover?(true) }
    override func mouseExited(with event: NSEvent) { hover?(false) }
}

/// Where the human last left a mini screen: its top-right corner, in screen points.
private let cornerKey = "projectionTopRight"
/// Whether the person last left a mini screen collapsed; new ones open the same way.
private let collapsedKey = "projectionCollapsed"

// All ScreenCaptureKit operations for this backend share one ReplayKit client lifetime.
/// A free-standing mini screen. Expanded, it shows the window's live picture and,
/// on hover, a bar to collapse it; collapsed, a small chip names the app. The picture
/// rolls up into the chip and down out of it, so both keep the top-right corner, which
/// is remembered for next time. Either can be dragged.
@available(macOS 15.2, *)
private final class Projection: NSObject, SCStreamDelegate, SCStreamOutput {
    private let display = AVSampleBufferDisplayLayer()
    private var stream: SCStream?
    private var panel: NSPanel?
    private let root = HoverView()
    private var screen = NSView()
    private var bar = NSView()
    private var chip = NSView()
    private var expandedSize = NSSize.zero
    private var collapsed = false
    /// Set while the code itself moves the panel, so only a drag is remembered.
    private var placing = false
    private let ended: (Bool) -> Void
    init(ended: @escaping (Bool) -> Void) { self.ended = ended }

    /// `near` is the shared window's frame in Quartz coordinates, when known.
    @MainActor func start(filter: SCContentFilter, owner: SCRunningApplication, near: CGRect?, slot: Int) async throws {
        let size = filter.contentRect.size
        guard size.width > 0, size.height > 0 else { try fail("共享目标没有有效尺寸") }
        let config = SCStreamConfiguration()
        let scale = min(1, min(720 / size.width, 480 / size.height))
        config.width = max(2, Int(size.width * scale))
        config.height = max(2, Int(size.height * scale))
        config.minimumFrameInterval = CMTime(value: 1, timescale: 10)
        config.queueDepth = 3
        config.showsCursor = false
        let capture = SCStream(filter: filter, configuration: config, delegate: self)
        self.stream = capture

        try capture.addStreamOutput(self, type: .screen, sampleHandlerQueue: .main)
        try await capture.startCapture()
        try Task.checkCancellation()
        let ratio = min(300 / size.width, 192 / size.height)
        expandedSize = NSSize(width: max(120, (size.width * ratio).rounded()), height: max(72, (size.height * ratio).rounded()))
        let panel = AgentPanel(contentRect: NSRect(origin: .zero, size: expandedSize),
                               styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.isMovableByWindowBackground = true
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let icon = NSRunningApplication(processIdentifier: owner.processID)?.icon
        root.frame = NSRect(origin: .zero, size: expandedSize)
        // Picture, bar and chip are laid out by hand as the panel swaps sizes.
        root.autoresizesSubviews = false
        screen = NSView(frame: root.bounds)
        screen.layer = display
        screen.wantsLayer = true
        display.videoGravity = .resizeAspect
        display.backgroundColor = NSColor.black.cgColor
        display.cornerRadius = 12
        display.masksToBounds = true
        root.addSubview(screen)
        bar = makeBar(owner.applicationName, icon: icon)
        bar.isHidden = true
        root.addSubview(bar)
        chip = makeChip(owner.applicationName, icon: icon)
        chip.isHidden = true
        root.addSubview(chip)
        root.hover = { [weak self] inside in
            guard let self, !self.collapsed else { return }
            self.bar.isHidden = !inside
        }
        panel.contentView = root
        self.panel = panel
        collapsed = UserDefaults.standard.bool(forKey: collapsedKey)
        panel.hasShadow = !collapsed
        screen.isHidden = collapsed
        chip.isHidden = !collapsed
        let opening = collapsed ? chip.frame.size : expandedSize
        panel.setFrame(NSRect(origin: origin(near: near, slot: slot, size: opening), size: opening), display: true)
        panel.orderFrontRegardless()
        reshadow()
        NotificationCenter.default.addObserver(self, selector: #selector(moved), name: NSWindow.didMoveNotification, object: panel)
    }
    @MainActor @objc private func moved() {
        guard !placing, let frame = panel?.frame else { return }
        UserDefaults.standard.set([frame.maxX, frame.maxY], forKey: cornerKey)
    }
    /// The remembered top-right corner when it is still on a screen, later slots stacking below it;
    /// else the bottom-right of the window's screen, later slots stacking above.
    @MainActor private func origin(near: CGRect?, slot: Int, size: NSSize) -> NSPoint {
        let lift = (size.height + 10) * CGFloat(slot)
        if let saved = UserDefaults.standard.array(forKey: cornerKey) as? [Double], saved.count == 2 {
            // The corner itself must still be on a screen; a collapsed chip is too short to inset.
            let corner = NSPoint(x: saved[0] - 8, y: saved[1] - 8)
            if NSScreen.screens.contains(where: { $0.frame.contains(corner) }) {
                return NSPoint(x: saved[0] - size.width, y: saved[1] - size.height - lift)
            }
        }
        let primary = NSScreen.screens.first
        let center = near.map { NSPoint(x: $0.midX, y: (primary?.frame.maxY ?? 0) - $0.midY) }
        let area = (center.flatMap { point in NSScreen.screens.first { $0.frame.contains(point) } } ?? NSScreen.main ?? primary)?.visibleFrame ?? .zero
        return NSPoint(x: area.maxX - 16 - size.width, y: area.minY + 16 + lift)
    }
    @MainActor private func toggleButton(_ symbol: String, _ label: String) -> NSButton {
        let button = ChipButton(frame: NSRect(x: 0, y: 0, width: 20, height: 20))
        button.isBordered = false
        button.wantsLayer = true
        button.layer?.backgroundColor = NSColor(white: 1, alpha: 0.14).cgColor
        button.layer?.cornerRadius = 10
        button.contentTintColor = NSColor(white: 0.96, alpha: 1)
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: label)?
            .withSymbolConfiguration(.init(pointSize: 9, weight: .semibold))
        button.toolTip = label
        button.target = self
        button.action = #selector(flip)
        return button
    }
    @MainActor private func nameLabel(_ title: String, width: CGFloat) -> NSTextField {
        let label = NSTextField(labelWithString: title)
        label.font = .systemFont(ofSize: 11, weight: .semibold)
        label.textColor = NSColor(white: 0.96, alpha: 1)
        label.lineBreakMode = .byTruncatingTail
        label.sizeToFit()
        label.frame.size.width = min(label.frame.width, width)
        return label
    }
    @MainActor private func iconView(_ icon: NSImage?, x: CGFloat, height: CGFloat) -> NSImageView {
        let view = NSImageView(frame: NSRect(x: x, y: (height - 16) / 2, width: 16, height: 16))
        view.image = icon
        return view
    }
    /// The hover bar across the top of the expanded picture.
    @MainActor private func makeBar(_ title: String, icon: NSImage?) -> NSView {
        let height: CGFloat = 30
        let view = NSView(frame: NSRect(x: 0, y: expandedSize.height - height, width: expandedSize.width, height: height))
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.72).cgColor
        view.layer?.cornerRadius = 12
        view.layer?.maskedCorners = [.layerMinXMaxYCorner, .layerMaxXMaxYCorner]
        view.addSubview(iconView(icon, x: 9, height: height))
        let label = nameLabel(title, width: expandedSize.width - 9 - 16 - 6 - 8 - 20 - 6)
        label.setFrameOrigin(NSPoint(x: 31, y: (height - label.frame.height) / 2))
        view.addSubview(label)
        let toggle = toggleButton("chevron.up", "收起小屏")
        toggle.setFrameOrigin(NSPoint(x: expandedSize.width - 6 - 20, y: (height - 20) / 2))
        view.addSubview(toggle)
        return view
    }
    /// The collapsed chip: a live dot, the app's icon and name, and a button to expand.
    @MainActor private func makeChip(_ title: String, icon: NSImage?) -> NSView {
        let height: CGFloat = 28
        let label = nameLabel(title, width: 150)
        let width = 10 + 6 + 7 + 16 + 6 + label.frame.width + 8 + 20 + 4
        let view = NSView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        view.wantsLayer = true
        view.layer?.backgroundColor = NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.72).cgColor
        view.layer?.cornerRadius = height / 2
        view.layer?.borderWidth = 1
        view.layer?.borderColor = NSColor(white: 1, alpha: 0.14).cgColor
        let dot = NSView(frame: NSRect(x: 10, y: (height - 6) / 2, width: 6, height: 6))
        dot.wantsLayer = true
        dot.layer?.backgroundColor = NSColor(calibratedRed: 0.298, green: 0.765, blue: 0.541, alpha: 1).cgColor
        dot.layer?.cornerRadius = 3
        view.addSubview(dot)
        view.addSubview(iconView(icon, x: 23, height: height))
        label.setFrameOrigin(NSPoint(x: 45, y: (height - label.frame.height) / 2))
        view.addSubview(label)
        let toggle = toggleButton("chevron.down", "展开小屏")
        toggle.setFrameOrigin(NSPoint(x: width - 4 - 20, y: (height - 20) / 2))
        view.addSubview(toggle)
        return view
    }
    @MainActor @objc private func flip() {
        show(collapsed: !collapsed)
        UserDefaults.standard.set(collapsed, forKey: collapsedKey)
    }
    /// Swaps picture and chip in place, keeping the top-right corner. A picture that would
    /// unroll past the bottom of the screen is lifted onto it.
    @MainActor private func show(collapsed: Bool) {
        guard let panel else { return }
        self.collapsed = collapsed
        let size = collapsed ? chip.frame.size : expandedSize
        var frame = NSRect(x: panel.frame.maxX - size.width, y: panel.frame.maxY - size.height, width: size.width, height: size.height)
        if let floor = (panel.screen ?? NSScreen.main)?.visibleFrame.minY, frame.minY < floor { frame.origin.y = floor }
        // `screen` hosts `display` directly (no CALayer delegate), so hiding/showing it outside a
        // non-animated transaction triggers Core Animation's 0.25s implicit crossfade (`transition`),
        // leaving the rectangular video layer visible behind the rounded chip for a moment.
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        if collapsed {
            bar.isHidden = true
            panel.hasShadow = false
        }
        screen.isHidden = collapsed
        chip.isHidden = !collapsed
        placing = true
        panel.setFrame(frame, display: true)
        placing = false
        // Expanding under the pointer shows the bar at once; no enter event follows.
        bar.isHidden = collapsed || !root.bounds.contains(root.convert(panel.mouseLocationOutsideOfEventStream, from: nil))
        reshadow()
        CATransaction.commit()
    }
    /// The chip goes without a window shadow: one computed before the swap is drawn keeps the
    /// picture's rectangle around it. The picture's is recomputed once its frame is on screen.
    @MainActor private func reshadow() {
        guard let panel else { return }
        panel.hasShadow = !collapsed
        guard !collapsed else { return }
        panel.display()
        DispatchQueue.main.async { [weak panel] in panel?.invalidateShadow() }
    }
    @MainActor func stop() {
        NotificationCenter.default.removeObserver(self)
        panel?.close()
        panel = nil
        if let capture = stream {
            stream = nil
            Task { try? await capture.stopCapture() }
        }
    }
    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sample.isValid, sample.imageBuffer != nil,
              let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
              info[.status] as? Int == SCFrameStatus.complete.rawValue else { return }
        let renderer = display.sampleBufferRenderer
        if renderer.requiresFlushToResumeDecoding { renderer.flush() }
        if renderer.isReadyForMoreMediaData { renderer.enqueue(sample) }
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let failure = error as NSError
        let stoppedByUser = failure.domain == SCStreamErrorDomain && failure.code == SCStreamError.Code.userStopped.rawValue
        DispatchQueue.main.async { self.ended(stoppedByUser) }
    }
}

@available(macOS 15.2, *)
@MainActor private final class CaptureHost: NSObject, NSApplicationDelegate, SCContentSharingPickerObserver {
    private var projections = [Int: Projection]()
    private var requests = [Int: Task<Void, Never>]()
    private var picking: (id: Int, slot: Int)?
    private let log = Logger(subsystem: "org.formicand.computer-use", category: "capture")

    func applicationDidFinishLaunching(_ notification: Notification) {
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                guard line.utf8.count <= 128 * 1024,
                      let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String: Any] else { exit(1) }
                DispatchQueue.main.async { self.receive(message) }
            }
            exit(0)
        }
    }

    private func send(_ message: [String: Any]) {
        do {
            let bytes = try JSONSerialization.data(withJSONObject: message)
            try FileHandle.standardOutput.write(contentsOf: bytes + Data([10]))
        } catch { exit(1) }
    }
    private func finish(_ id: Int, userStopped: Bool) {
        requests.removeValue(forKey: id)?.cancel()
        guard let projection = projections.removeValue(forKey: id) else { return }
        projection.stop()
        log.info("Projection ended id=\(id) userStopped=\(userStopped)")
        send(["closed": id, "userStopped": userStopped])
    }
    private func receive(_ message: [String: Any]) {
        guard let id = message["id"] as? Int, let op = message["operation"] as? String else { return }
        if op == "close" {
            if picking?.id == id { picking = nil; SCContentSharingPicker.shared.isActive = false }
            finish(id, userStopped: false)
            return
        }
        if op == "pick", let slot = message["slot"] as? Int {
            guard picking == nil else { send(["id": id, "error": "共享选择器已打开"]); return }
            picking = (id, slot)
            let picker = SCContentSharingPicker.shared
            var config = SCContentSharingPickerConfiguration()
            config.allowedPickerModes = [.singleApplication, .singleWindow]
            config.allowsChangingSelectedContent = false
            picker.defaultConfiguration = config
            picker.remove(self)
            picker.add(self)
            picker.isActive = true
            picker.present()
            return
        }
        requests[id] = Task {
            defer { requests.removeValue(forKey: id) }
            do {
                try Task.checkCancellation()
                if op == "observe" {
                    let result = try await Helper.execute(message)
                    try Task.checkCancellation()
                    send(["id": id, "result": result])
                } else if op == "open", let slot = message["slot"] as? Int {
                    guard CGPreflightScreenCaptureAccess() else { try fail("需要屏幕录制权限") }
                    let target = try WindowTarget(message)
                    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                    let (window, owner, _) = try target.captureWindow(in: content)
                    try await open(id, slot: slot, filter: SCContentFilter(desktopIndependentWindow: window),
                                   owner: owner, windowID: window.windowID, near: window.frame)
                } else { try fail("未知捕获请求") }
            } catch { report(id, error) }
        }
    }
    private func report(_ id: Int, _ error: Error) {
        finish(id, userStopped: false)
        let failure = error as? Failure
        let code = failure?.code ?? "capture_failed"
        send(["id": id, "error": failure?.message ?? error.localizedDescription, "errorCode": code == "native_rejected" ? "capture_failed" : code])
    }
    private func open(_ id: Int, slot: Int, filter: SCContentFilter, owner: SCRunningApplication,
                      windowID: CGWindowID?, near: CGRect?) async throws {
        try Task.checkCancellation()
        let projection = Projection { [weak self] user in self?.finish(id, userStopped: user) }
        projections[id] = projection
        try await projection.start(filter: filter, owner: owner, near: near, slot: slot)
        try Task.checkCancellation()
        guard projections[id] === projection else { try fail("共享投影已关闭") }
        var target: [String: Any] = ["pid": owner.processID, "bundleId": owner.bundleIdentifier]
        if let windowID { target["windowId"] = windowID }
        send(["id": id, "result": target])
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in
            guard let request = picking else { return }
            picking = nil
            send(["id": request.id, "result": NSNull()])
        }
    }
    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor in
            guard let request = picking else { return }
            picking = nil
            report(request.id, error)
        }
    }
    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor in
            guard stream == nil, let request = picking else { return }
            picking = nil
            let id = request.id
            requests[id] = Task {
                defer { requests.removeValue(forKey: id) }
                do {
                    if filter.style == .window, filter.includedWindows.count == 1,
                       let window = filter.includedWindows.first, let owner = window.owningApplication {
                        try await open(id, slot: request.slot, filter: filter, owner: owner, windowID: window.windowID, near: window.frame)
                    } else if filter.style == .application, filter.includedApplications.count == 1,
                              let app = filter.includedApplications.first {
                        try await open(id, slot: request.slot, filter: filter, owner: app, windowID: nil, near: nil)
                    } else { try fail("无法确定共享目标") }
                } catch { report(id, error) }
            }
        }
    }
}

@available(macOS 15.2, *)
@MainActor func runCaptureHost() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    let delegate = CaptureHost()
    app.delegate = delegate
    withExtendedLifetime(delegate) { app.run() }
}
