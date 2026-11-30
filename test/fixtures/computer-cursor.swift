import AppKit

@main @MainActor struct CursorProbe {
    static func main() throws {
        NSApplication.shared.setActivationPolicy(.accessory)
        guard let screen = NSScreen.screens.first else { exit(77) }
        if let index = CommandLine.arguments.firstIndex(of: "--cursor-pid"),
           CommandLine.arguments.count > index+1, let pid = pid_t(CommandLine.arguments[index+1]) {
            for _ in 0..<40 {
                let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
                if let window = windows.first(where: {
                    $0[kCGWindowLayer as String] as? Int == NSWindow.Level.statusBar.rawValue &&
                    $0[kCGWindowOwnerPID as String] as? pid_t == pid
                }), let id = window[kCGWindowNumber as String] as? Int { print(id); return }
                Thread.sleep(forTimeInterval: 0.02)
            }
            exit(1)
        }
        let edge = CGPoint(x: screen.frame.maxX - 3, y: screen.frame.maxY - 3)
        guard let probe = showAgentCursor(at: edge, label: "Agent · Chrome 后台"), let arrow = probe.contentView as? AgentPointerView else {exit(1)}
        let actual = probe.convertPoint(toScreen: arrow.tip)
        guard abs(actual.x - edge.x) < 1, abs(actual.y - (screen.frame.maxY - edge.y)) < 1 else {exit(1)}
        probe.orderOut(nil)
        if CommandLine.arguments.contains("--target") {
            let target = NSPanel(contentRect: NSRect(x: 60, y: 60, width: 40, height: 40),
                                 styleMask: [.nonactivatingPanel, .borderless], backing: .buffered, defer: false)
            target.orderBack(nil)
            FileHandle.standardOutput.write(Data("\(target.windowNumber)\n".utf8))
            FileHandle.standardInput.readabilityHandler = { handle in
                if handle.availableData.isEmpty { exit(0) }
            }
            withExtendedLifetime(target) { NSApp.run() }
            return
        }
        let mouse = NSEvent.mouseLocation
        let foreground = NSWorkspace.shared.frontmostApplication?.processIdentifier
        let target = Process(), output = Pipe(), input = Pipe()
        target.executableURL = URL(fileURLWithPath: CommandLine.arguments[0])
        target.arguments = ["--target"]
        target.standardOutput = output
        target.standardInput = input
        try target.run()
        defer { try? input.fileHandleForWriting.close(); target.waitUntilExit() }
        let id = String(decoding: output.fileHandleForReading.availableData, as: UTF8.self)
        guard let targetID = CGWindowID(id.trimmingCharacters(in: .whitespacesAndNewlines)),
              let cursor = showAgentCursor(at: CGPoint(x: 70, y: screen.frame.maxY - 70)) else { exit(1) }
        defer { cursor.orderOut(nil) }
        for _ in 0..<25 {
            RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02))
            let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
            let order = windows.compactMap { $0[kCGWindowNumber as String] as? Int }
            if let overlay = order.firstIndex(of: cursor.windowNumber), let targetIndex = order.firstIndex(of: Int(targetID)),
               overlay < targetIndex, cursor.level.rawValue > NSWindow.Level.floating.rawValue, NSEvent.mouseLocation == mouse, cursor.ignoresMouseEvents, !cursor.canBecomeKey, !cursor.canBecomeMain, !cursor.isKeyWindow, cursor.isVisible,
               cursor.styleMask.contains(.nonactivatingPanel), cursor.frame.contains(NSPoint(x: 70, y: 70)),
               NSWorkspace.shared.frontmostApplication?.processIdentifier == foreground { return }
        }
        throw NSError(domain: "CursorProbe", code: 1, userInfo: [NSLocalizedDescriptionKey: "The nonactivating cursor did not appear above the target process window."])
    }
}
