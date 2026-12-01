import AppKit
import AVFoundation
import ScreenCaptureKit
import OSLog

/// The Formicand client window a projection docks to: the largest on-screen
/// normal window of any Formicand build. Nil when Formicand is running but
/// hidden or minimized; `.none` when no Formicand app runs at all.
@MainActor private func clientWindow() -> (number: Int, frame: NSRect)?? {
    let prefix = "io.github.suntianc.formicand"
    let pids = Set(NSWorkspace.shared.runningApplications
        .filter { $0.bundleIdentifier?.hasPrefix(prefix) == true }.map(\.processIdentifier))
    guard !pids.isEmpty else { return .none }
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    guard let primary = NSScreen.screens.first else { return .some(nil) }
    var best: (number: Int, frame: NSRect)?
    for window in windows {
        guard let pid = window[kCGWindowOwnerPID as String] as? pid_t, pids.contains(pid),
              window[kCGWindowLayer as String] as? Int == 0,
              let number = window[kCGWindowNumber as String] as? Int,
              let bounds = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds), rect.width > 200, rect.height > 200 else { continue }
        let frame = NSRect(x: rect.minX, y: primary.frame.maxY - rect.maxY, width: rect.width, height: rect.height)
        if best.map({ $0.frame.width * $0.frame.height < frame.width * frame.height }) ?? true { best = (number, frame) }
    }
    return .some(best)
}

private final class ChipButton: NSButton {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

// All ScreenCaptureKit operations for this backend share one ReplayKit client lifetime.
@available(macOS 15.2, *)
private final class Projection: NSObject, SCStreamDelegate, SCStreamOutput {
    private let display = AVSampleBufferDisplayLayer()
    private var stream: SCStream?
    private var panel: NSPanel?
    private var screen = NSView()
    private var chip = NSView()
    private var toggle = ChipButton()
    private var expandedSize = NSSize.zero
    private var collapsed = false
    private var slot = 0
    /// Gaps from the top-right corner of the client to that of the expanded panel, once dragged.
    private var offset: NSPoint?
    private var placed: NSRect?
    private var follower: Timer?
    private var clientFrame: NSRect?
    private var still = 0
    private let ended: (Bool) -> Void
    init(ended: @escaping (Bool) -> Void) { self.ended = ended }

    @MainActor func start(filter: SCContentFilter, title: String, slot: Int) async throws {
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
        self.slot = slot
        let panel = AgentPanel(contentRect: NSRect(origin: .zero, size: expandedSize),
                               styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        let root = NSView(frame: NSRect(origin: .zero, size: expandedSize))
        screen = NSView(frame: root.bounds)
        screen.autoresizingMask = [.width, .height]
        screen.layer = display
        screen.wantsLayer = true
        display.videoGravity = .resizeAspect
        display.backgroundColor = NSColor.black.cgColor
        display.cornerRadius = 12
        display.masksToBounds = true
        root.addSubview(screen)
        root.addSubview(makeChip(title))
        panel.contentView = root
        self.panel = panel
        place()
        poll(every: 0.25)
    }
    /// Polls slowly while the client is still and every frame while it moves.
    /// The timer retains the projection until stop() invalidates it.
    @MainActor private func poll(every interval: TimeInterval) {
        follower?.invalidate()
        let timer = Timer(timeInterval: interval, target: self, selector: #selector(follow), userInfo: nil, repeats: true)
        RunLoop.main.add(timer, forMode: .common)
        follower = timer
    }
    @MainActor @objc private func follow() {
        let moved = place()
        let fast = (follower?.timeInterval ?? 1) < 0.1
        if moved { still = 0 } else { still += 1 }
        if moved && !fast { poll(every: 1.0 / 60) }
        if fast && still > 30 { poll(every: 0.25) }
    }
    @MainActor private func makeChip(_ title: String) -> NSView {
        let label = NSTextField(labelWithString: title)
        label.font = .systemFont(ofSize: 11, weight: .semibold)
        label.textColor = NSColor(white: 0.96, alpha: 1)
        label.lineBreakMode = .byTruncatingTail
        label.sizeToFit()
        let labelWidth = min(label.frame.width, 150)
        let width = 9 + 6 + 6 + labelWidth + 6 + 20 + 3
        chip = NSView(frame: NSRect(x: 8, y: expandedSize.height - 8 - 24, width: width, height: 24))
        chip.autoresizingMask = [.minYMargin]
        chip.wantsLayer = true
        chip.layer?.backgroundColor = NSColor(calibratedRed: 0.094, green: 0.094, blue: 0.106, alpha: 0.5).cgColor
        chip.layer?.cornerRadius = 12
        let dot = NSView(frame: NSRect(x: 9, y: 9, width: 6, height: 6))
        dot.wantsLayer = true
        dot.layer?.backgroundColor = NSColor(calibratedRed: 0.298, green: 0.765, blue: 0.541, alpha: 1).cgColor
        dot.layer?.cornerRadius = 3
        label.frame = NSRect(x: 21, y: (24 - label.frame.height) / 2, width: labelWidth, height: label.frame.height)
        toggle = ChipButton(frame: NSRect(x: width - 23, y: 2, width: 20, height: 20))
        toggle.isBordered = false
        toggle.wantsLayer = true
        toggle.layer?.backgroundColor = NSColor(white: 1, alpha: 0.14).cgColor
        toggle.layer?.cornerRadius = 10
        toggle.contentTintColor = NSColor(white: 0.96, alpha: 1)
        toggle.target = self
        toggle.action = #selector(flip)
        chip.addSubview(dot)
        chip.addSubview(label)
        chip.addSubview(toggle)
        paintToggle()
        return chip
    }
    @MainActor private func paintToggle() {
        let name = collapsed ? "chevron.down" : "chevron.up"
        let label = collapsed ? "展开小屏" : "收起小屏"
        toggle.image = NSImage(systemSymbolName: name, accessibilityDescription: label)?
            .withSymbolConfiguration(.init(pointSize: 9, weight: .semibold))
        toggle.toolTip = label
    }
    @MainActor @objc private func flip() {
        collapsed.toggle()
        screen.isHidden = collapsed
        paintToggle()
        place()
    }
    /// Keeps the panel at the same place on the client window: by default on
    /// the right, a little above the middle. A drag moves that place. The panel
    /// stays just above the client window, so apps in front of Formicand stay in front.
    /// Returns whether the client window moved or resized since the last call.
    @discardableResult @MainActor private func place() -> Bool {
        guard let panel else { return false }
        let client = clientWindow()
        let area: NSRect
        switch client {
        case .some(.none):
            if panel.isVisible { panel.orderOut(nil) }
            clientFrame = nil
            return false
        case .some(.some(let window)): area = window.frame
        case .none: area = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame ?? .zero
        }
        // The expanded rectangle; collapsed, the chip keeps its place at its top-left.
        func expanded(from frame: NSRect) -> NSRect {
            collapsed
                ? NSRect(x: frame.minX - 8, y: frame.maxY + 8 - expandedSize.height, width: expandedSize.width, height: expandedSize.height)
                : frame
        }
        // AppKit rounds window origins, so only a shift beyond rounding counts as a drag.
        if let last = placed, panel.isVisible,
           abs(panel.frame.minX - last.minX) > 1 || abs(panel.frame.minY - last.minY) > 1 {
            let moved = expanded(from: panel.frame)
            offset = NSPoint(x: area.maxX - moved.maxX, y: area.maxY - moved.maxY)
        }
        let gap = offset ?? NSPoint(
            x: 14,
            y: max(56, (area.height - expandedSize.height) * 0.3) + (expandedSize.height + 10) * CGFloat(slot))
        var rect = NSRect(x: area.maxX - gap.x - expandedSize.width, y: area.maxY - gap.y - expandedSize.height,
                          width: expandedSize.width, height: expandedSize.height)
        let bounds = area.insetBy(dx: 8, dy: 8)
        rect.origin.x = min(max(rect.minX, bounds.minX), bounds.maxX - rect.width)
        rect.origin.y = min(max(rect.minY, bounds.minY), bounds.maxY - rect.height)
        rect.origin = NSPoint(x: rect.minX.rounded(), y: rect.minY.rounded())
        let frame = collapsed
            ? NSRect(x: rect.minX + 8, y: rect.maxY - 8 - chip.frame.height, width: chip.frame.width, height: chip.frame.height)
            : rect
        chip.setFrameOrigin(collapsed ? .zero : NSPoint(x: 8, y: expandedSize.height - 8 - chip.frame.height))
        if panel.frame != frame {
            panel.setFrame(frame, display: true)
            // The window shadow keeps its old outline until it is recomputed.
            panel.invalidateShadow()
        }
        placed = frame
        if case .some(.some(let window)) = client {
            panel.level = .normal
            panel.order(.above, relativeTo: window.number)
        } else {
            panel.level = .floating
            if !panel.isVisible { panel.orderFrontRegardless() }
        }
        defer { clientFrame = area }
        return clientFrame.map { $0 != area } ?? false
    }
    @MainActor func stop() {
        follower?.invalidate()
        follower = nil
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
                                   owner: owner, windowID: window.windowID)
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
                      windowID: CGWindowID?) async throws {
        try Task.checkCancellation()
        let projection = Projection { [weak self] user in self?.finish(id, userStopped: user) }
        projections[id] = projection
        try await projection.start(filter: filter, title: owner.applicationName, slot: slot)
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
                        try await open(id, slot: request.slot, filter: filter, owner: owner, windowID: window.windowID)
                    } else if filter.style == .application, filter.includedApplications.count == 1,
                              let app = filter.includedApplications.first {
                        try await open(id, slot: request.slot, filter: filter, owner: app, windowID: nil)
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
