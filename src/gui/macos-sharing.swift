import AppKit
import AVFoundation
import ScreenCaptureKit
import OSLog

// All ScreenCaptureKit operations for this backend share one ReplayKit client lifetime.
@available(macOS 15.2, *)
private final class Projection: NSObject, SCStreamDelegate, SCStreamOutput, NSWindowDelegate {
    private let display = AVSampleBufferDisplayLayer()
    private var stream: SCStream?
    private var panel: NSPanel?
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
        let ratio = min(320 / size.width, 205 / size.height)
        let rect = NSRect(x: 0, y: 0, width: max(80, size.width * ratio), height: max(50, size.height * ratio))
        let panel = AgentPanel(contentRect: rect, styleMask: [.titled, .closable, .nonactivatingPanel, .resizable], backing: .buffered, defer: false)
        panel.title = title
        panel.contentAspectRatio = size
        panel.isReleasedWhenClosed = false
        panel.hidesOnDeactivate = false
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.delegate = self
        let view = NSView()
        view.layer = display
        view.wantsLayer = true
        display.videoGravity = .resizeAspect
        panel.contentView = view
        if let screen = NSScreen.main {
            let area = screen.visibleFrame
            let columns = max(1, Int(area.width / (rect.width + 12)))
            let x = area.maxX - (rect.width + 12) * CGFloat(slot % columns + 1)
            let y = area.maxY - (panel.frame.height + 10) * CGFloat(slot / columns + 1)
            panel.setFrameOrigin(NSPoint(x: x, y: max(area.minY, y)))
        }
        self.panel = panel
        panel.orderFrontRegardless()
    }
    @MainActor func stop() {
        panel?.delegate = nil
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
    func windowWillClose(_ notification: Notification) { ended(true) }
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
