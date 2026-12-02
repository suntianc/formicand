import AppKit
import ApplicationServices
import ScreenCaptureKit
import ImageIO
import UniformTypeIdentifiers
import Carbon
import CryptoKit

struct Failure: Error { let message: String; let code: String; let dispatchStatus: String }
// The helper executes one request, so this status cannot leak between requests.
var inputDispatchStatus = "not_sent"
private func observationTimestamp() -> String {
    Date.now.ISO8601Format(.init(includingFractionalSeconds: true))
}
// Confine each AX scan and its completeness state to the task doing that observation.
final class AXScan {
    let deadline: TimeInterval
    var incomplete = false
    init(_ seconds: TimeInterval) { deadline = ProcessInfo.processInfo.systemUptime + seconds }
    var expired: Bool { Task.isCancelled || ProcessInfo.processInfo.systemUptime >= deadline }
}
func fail(_ message: String, _ code: String = "native_rejected") throws -> Never {
    throw Failure(message: message, code: code, dispatchStatus: inputDispatchStatus)
}
/// Seconds since the person last used the keyboard or pointer. Input this helper posts to a
/// process never enters the session event stream, so the Agent's own input does not count.
func humanIdleSeconds() -> Double {
    CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
}
/// The Agent waits while the person works in the target app, or anywhere before taking the foreground.
func refuseWhileHumanActive(_ app: NSRunningApplication, activating: Bool, _ message: String) throws {
    guard humanIdleSeconds() < 1.5,
          activating || NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { return }
    try fail(message, "user_active")
}
/// Electron apps build their accessibility tree only after an assistive client asks for it.
func requestManualAccessibility(_ pid: pid_t) async {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    let attribute = "AXManualAccessibility" as CFString
    func enabled() -> Bool {
        var value: CFTypeRef?
        return AXUIElementCopyAttributeValue(app, attribute, &value) == .success && (value as? Bool) == true
    }
    guard !enabled(), AXUIElementSetAttributeValue(app, attribute, kCFBooleanTrue) == .success, enabled() else { return }
    // The tree fills in asynchronously after the first request.
    try? await Task.sleep(nanoseconds: 300_000_000)
}
func controlBlockReason() -> String {
    guard let foreground = NSWorkspace.shared.frontmostApplication,
          foreground.bundleIdentifier != "com.apple.loginwindow" else { return "桌面已锁定或没有可操作的前台应用，请解锁后重试" }
    if IsSecureEventInputEnabled() { return "系统正在使用安全键盘输入，请退出密码输入框或处理系统弹窗后重试" }
    if !CGPreflightPostEventAccess() { return "系统未允许发送输入事件，请检查辅助功能权限后重试" }
    return ""
}
func visibleFrame(_ window: [String: Any]) -> CGRect? {
    guard (window[kCGWindowIsOnscreen as String] as? Bool) == true,
          (window[kCGWindowLayer as String] as? Int) == 0,
          (window[kCGWindowAlpha as String] as? Double ?? 1) > 0,
          let bounds = window[kCGWindowBounds as String] as? NSDictionary,
          let frame = CGRect(dictionaryRepresentation: bounds), frame.width > 1, frame.height > 1 else { return nil }
    return frame
}
func windows() -> [[String: Any]] {
    let values = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    return values.compactMap { window in
        guard visibleFrame(window) != nil,
              let pid = window[kCGWindowOwnerPID as String] as? Int32,
              let id = window[kCGWindowNumber as String] as? UInt32,
              let app = NSRunningApplication(processIdentifier: pid),
              app.activationPolicy == .regular, let bundle = app.bundleIdentifier else { return nil }
        return ["pid": Int(pid), "windowId": Int(id), "bundleId": bundle,
                "application": app.localizedName ?? bundle,
                "title": window[kCGWindowName as String] as? String ?? ""]
    }
}
struct WindowTarget {
    let pid: pid_t
    let id: CGWindowID
    let bundle: String

    init(_ request: [String: Any]) throws {
        guard let target = request["target"] as? [String: Any],
              let pid = target["pid"] as? Int32, pid > 0,
              let id = target["windowId"] as? UInt32, id > 0,
              let bundle = target["bundleId"] as? String, !bundle.isEmpty else {
            try fail("窗口目标缺少有效 PID、窗口 ID 或应用标识", "invalid_target")
        }
        self.pid = pid; self.id = id; self.bundle = bundle
    }
    func frame() throws -> CGRect {
        let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, id) as? [[String: Any]] ?? []
        guard let row = rows.first(where: { ($0[kCGWindowNumber as String] as? UInt32) == id }),
              let frame = visibleFrame(row) else {
            try fail("目标窗口已关闭、隐藏或无有效尺寸", "window_unavailable")
        }
        guard row[kCGWindowOwnerPID as String] as? Int32 == pid else {
            try fail("目标窗口的所属进程已改变", "target_changed")
        }
        return frame
    }
    @available(macOS 14.0, *)
    func captureWindow(in content: SCShareableContent) throws -> (SCWindow, SCRunningApplication, CGRect) {
        guard let window = content.windows.first(where: { $0.windowID == id }),
              let owner = window.owningApplication else {
            try fail("屏幕共享当前找不到目标窗口，请重新发现窗口", "window_unavailable")
        }
        guard owner.processID == pid, owner.bundleIdentifier == bundle else {
            try fail("屏幕共享窗口的所属应用已改变，请重新选择", "target_changed")
        }
        return (window, owner, try frame())
    }
}
func checkTarget(_ request: [String: Any]) throws -> (NSRunningApplication, UInt32, CGRect) {
    let target = try WindowTarget(request)
    let frame = try target.frame()
    guard let app = NSRunningApplication(processIdentifier: target.pid), !app.isTerminated else {
        try fail("系统当前无法找到目标应用进程", "application_unavailable")
    }
    guard app.bundleIdentifier == target.bundle else { try fail("目标进程的应用标识不匹配", "target_changed") }
    return (app, target.id, frame)
}
func windowElement(_ pid: pid_t, _ frame: CGRect, _ scan: AXScan? = nil) -> AXUIElement? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.25)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &value) == .success,
          let candidates = value as? [AXUIElement] else { return nil }
    var match: AXUIElement?
    for candidate in candidates {
        if let scan {
            if scan.expired { return nil }
            AXUIElementSetMessagingTimeout(candidate, 0.1)
        }
        var position: CFTypeRef?, size: CFTypeRef?
        guard AXUIElementCopyAttributeValue(candidate, kAXPositionAttribute as CFString, &position) == .success,
              AXUIElementCopyAttributeValue(candidate, kAXSizeAttribute as CFString, &size) == .success,
              let position = position, let size = size,
              CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { continue }
        var p = CGPoint.zero, s = CGSize.zero
        guard AXValueGetValue(position as! AXValue, .cgPoint, &p),
              AXValueGetValue(size as! AXValue, .cgSize, &s) else { continue }
        if abs(p.x - frame.minX) < 1 && abs(p.y - frame.minY) < 1 &&
           abs(s.width - frame.width) < 1 && abs(s.height - frame.height) < 1 {
            // Coincident windows cannot be distinguished by public AX geometry.
            guard match == nil else { return nil }
            match = candidate
        }
    }
    return match
}
func axAttribute(_ element: AXUIElement, _ attribute: String, _ scan: AXScan? = nil) -> CFTypeRef? {
    if let scan, scan.expired { scan.incomplete = true; return nil }
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    if result != .success {
        // Unsupported/no-value optional attributes are normal. A transport or
        // invalid-element failure makes absence unprovable in this observation.
        if result != .attributeUnsupported && result != .noValue { scan?.incomplete = true }
        return nil
    }
    return value
}
private func elementFrame(_ element: AXUIElement) -> CGRect? {
    guard let position = axAttribute(element, kAXPositionAttribute),
          let size = axAttribute(element, kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID() else { return nil }
    var origin = CGPoint.zero, extent = CGSize.zero
    guard AXValueGetValue(position as! AXValue, .cgPoint, &origin),
          AXValueGetValue(size as! AXValue, .cgSize, &extent), extent.width > 0, extent.height > 0 else { return nil }
    return CGRect(origin: origin, size: extent)
}
func elementCenter(_ element: AXUIElement) -> CGPoint? {
    elementFrame(element).map { CGPoint(x: $0.midX, y: $0.midY) }
}

func axChildren(_ element: AXUIElement, _ scan: AXScan? = nil) -> [AXUIElement] {
    return axAttribute(element, kAXChildrenAttribute, scan) as? [AXUIElement] ?? []
}
func axNode(_ element: AXUIElement, _ path: [Int], _ scan: AXScan? = nil) -> [String: Any] {
    let observedRole = axAttribute(element, kAXRoleAttribute, scan) as? String
    if observedRole == nil { scan?.incomplete = true }
    let role = observedRole ?? "AXUnknown"
    let subrole = axAttribute(element, kAXSubroleAttribute, scan) as? String ?? ""
    let secure = role == "AXSecureTextField" || subrole == "AXSecureTextField"
    let title = axAttribute(element, kAXTitleAttribute, scan) as? String ?? ""
    let description = axAttribute(element, kAXDescriptionAttribute, scan) as? String ?? ""
    let name = title.isEmpty ? description : title
    // Secure text is neither returned nor included in fingerprints/action parameters.
    let value = secure ? nil : axAttribute(element, kAXValueAttribute, scan) as? String
    if role.count > 64 || title.count > 240 || description.count > 240 || (value?.count ?? 0) > 240 { scan?.incomplete = true }
    let enabled = axAttribute(element, kAXEnabledAttribute, scan) as? Bool ?? true
    let identity = String(CFHash(element))
    var signature: [String: Any] = ["identity": identity, "identifier": axAttribute(element, kAXIdentifierAttribute, scan) as? String ?? "",
        "role": role, "subrole": subrole, "title": String(title.prefix(8192)), "description": String(description.prefix(8192)),
        "value": String((value ?? "").prefix(16_384)), "enabled": enabled]
    var position = CGPoint.zero, size = CGSize.zero
    if let rawPosition = axAttribute(element, kAXPositionAttribute, scan), CFGetTypeID(rawPosition) == AXValueGetTypeID(),
       AXValueGetValue(rawPosition as! AXValue, .cgPoint, &position) {
        signature["x"] = position.x; signature["y"] = position.y
    }
    if let rawSize = axAttribute(element, kAXSizeAttribute, scan), CFGetTypeID(rawSize) == AXValueGetTypeID(),
       AXValueGetValue(rawSize as! AXValue, .cgSize, &size) {
        signature["width"] = size.width; signature["height"] = size.height
    }
    var actions = [String](), nativeActions: CFArray?
    let actionResult = AXUIElementCopyActionNames(element, &nativeActions)
    if actionResult == .cannotComplete || actionResult == .invalidUIElement { scan?.incomplete = true }
    if !secure && actionResult == .success, let names = nativeActions as? [String], names.contains(kAXPressAction) { actions.append("press") }
    if !secure && actionResult == .success, let names = nativeActions as? [String], names.contains(kAXConfirmAction) { actions.append("confirm") }
    var settable: DarwinBoolean = false
    if !secure && ["AXTextField", "AXTextArea", "AXComboBox"].contains(role) &&
       AXUIElementIsAttributeSettable(element, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        actions.append("set_value")
    }
    signature["actions"] = actions
    let data = (try? JSONSerialization.data(withJSONObject: signature, options: [.sortedKeys])) ?? Data()
    let fingerprint = SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    let key = path.isEmpty ? "root" : path.map(String.init).joined(separator: ".")
    var result: [String: Any] = ["elementId": key, "path": path, "identity": identity, "fingerprint": fingerprint,
        "role": secure ? "AXSecureTextField" : String(role.prefix(64)), "name": String(name.prefix(240)),
        "enabled": enabled, "actions": secure ? [] : actions]
    if let value = value { result["value"] = String(value.prefix(240)) }
    if !path.isEmpty { result["parentId"] = path.count == 1 ? "root" : path.dropLast().map(String.init).joined(separator: ".") }
    return result
}
// Keep only the path to the next unread node. Recheck the native identity at each
// level so a navigation or insertion cannot silently redirect a continuation.
struct AXPageAnchor {
    let path: [Int]
    let identities: [String]
    init?(_ value: Any?) {
        guard let value = value as? [String: Any], let path = value["path"] as? [Int],
              let ids = value["identities"] as? [String], path.count <= 32,
              path.allSatisfy({ (0...100_000).contains($0) }), ids.count == path.count + 1 else { return nil }
        self.path = path
        self.identities = ids
    }
}

private func documentURL(_ value: CFTypeRef?) -> String? {
    (value as? URL)?.absoluteString ?? (value as? String)
}

private func isBrowser(_ bundle: String) -> Bool {
    let browsers = ["com.google.Chrome", "com.apple.Safari", "com.microsoft.edgemac", "org.mozilla.firefox",
                    "com.brave.Browser", "company.thebrowser.Browser", "com.vivaldi.Vivaldi", "com.operasoftware.Opera"]
    return browsers.contains { bundle == $0 || bundle.hasPrefix($0 + ".") }
}

// Use a bounded, role-only search if the public AX page ended in the browser toolbar.
private func webContentState(_ root: AXUIElement, frame: CGRect, observedArea: AXUIElement?, browser: Bool) -> String? {
    let scan = AXScan(0.5)
    let address = documentURL(axAttribute(root, kAXDocumentAttribute, scan))
    let expectsWeb = browser || address?.hasPrefix("https://") == true || address?.hasPrefix("http://") == true
    if !expectsWeb && observedArea == nil { return nil }
    // The window's AXDocument can retain the previous URL after Chrome commits a navigation.
    // Use the visible top-level web area; a nested iframe or toolbar extension is not the page.
    func visibleSize(_ element: AXUIElement) -> CGFloat {
        guard let rect = elementFrame(element) else { return 0 }
        let visible = frame.intersection(rect)
        return visible.isNull ? 0 : visible.width * visible.height
    }
    var area = observedArea
    if area.map(visibleSize) ?? 0 <= frame.width * frame.height / 2 {
        area = nil
        var stack = [root], visited = 0, largest: CGFloat = 0
        while let element = stack.popLast(), visited < 512, !scan.expired {
            visited += 1
            let role = axAttribute(element, kAXRoleAttribute, scan) as? String
            if role == "AXWebArea" {
                let size = visibleSize(element)
                if size > largest { area = element; largest = size }
                else if size == largest { area = nil }
            } else if role != "AXToolbar" && role != "AXMenuBar" && role != "AXMenu" {
                stack.append(contentsOf: axChildren(element, scan).reversed())
            }
        }
        if !stack.isEmpty { return "unknown" }
    }
    guard let area else { return "unknown" }

    // Prefer a page's main landmark. Ignore navigation, progress indicators and status announcements
    // when deciding whether the page has actual content. Reading the web area is independent of AX pagination.
    func busy(_ element: AXUIElement) -> Bool {
        axAttribute(element, "AXElementBusy", scan) as? Bool == true ||
            axAttribute(element, "AXARIABusy", scan) as? Bool == true
    }
    if busy(area) || axAttribute(area, "AXLoaded", scan) as? Bool == false { return "loading" }
    var hasContent = false, loading = false, mainSeen = false, mainContent = false
    var stack: [(AXUIElement, Bool)] = [(area, false)], visited = 0
    let landmarks = ["AXLandmarkNavigation", "AXLandmarkBanner", "AXLandmarkContentInfo", "AXLandmarkComplementary"]
    let contentRoles = ["AXStaticText", "AXHeading", "AXLink", "AXButton", "AXImage", "AXTextField",
                        "AXTextArea", "AXCheckBox", "AXRadioButton", "AXComboBox", "AXPopUpButton"]
    let loadingLabels = ["loading", "loading content", "please wait", "加载中", "正在加载", "请稍候"]
    while let (element, insideMain) = stack.popLast(), visited < 400, !scan.expired {
        visited += 1
        guard let role = axAttribute(element, kAXRoleAttribute, scan) as? String else { continue }
        let subrole = axAttribute(element, kAXSubroleAttribute, scan) as? String ?? ""
        if landmarks.contains(subrole) || (role == "AXWebArea" && !CFEqual(area, element)) { continue }
        let isMain = subrole == "AXLandmarkMain"
        if isMain {
            mainSeen = true
            if busy(element) { return "loading" }
        }
        if role == "AXProgressIndicator" || (role == "AXGroup" && !isMain && busy(element)) {
            loading = true
            continue
        }
        if contentRoles.contains(role) {
            let label = [kAXTitleAttribute, kAXValueAttribute, kAXDescriptionAttribute].lazy
                .compactMap { axAttribute(element, $0, scan) as? String }
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.first { !$0.isEmpty } ?? ""
            let normalized = label.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: ".… "))
            if loadingLabels.contains(normalized) { loading = true; continue }
            if !label.isEmpty {
                hasContent = true
                if insideMain || isMain { mainContent = true; break }
            }
        }
        stack.append(contentsOf: axChildren(element, scan).reversed().map { ($0, insideMain || isMain) })
    }
    if mainContent || (!mainSeen && hasContent) { return "content_present" }
    if loading { return "loading" }
    return !stack.isEmpty || scan.incomplete || scan.expired ? "unknown" : "empty"
}

func accessibilitySnapshot(_ target: WindowTarget, _ frame: CGRect, maxElements: Int, start: AXPageAnchor?) throws -> [String: Any] {
    let scan = AXScan(maxElements > 200 ? 4 : 2)
    guard AXIsProcessTrusted(), let root = windowElement(target.pid, frame, scan) else {
        if start != nil { try fail("无法核对窗口续读位置，请重新观察", "stale_cursor") }
        var unavailable: [String: Any] = ["text": "", "tree": ["elements": [], "available": false, "truncated": false]]
        if isBrowser(target.bundle) { unavailable["pageLoadState"] = "unknown" }
        return unavailable
    }
    var nodes = [[String: Any]](), lines = [String](), emitted = Set<String>()
    var next: [String: Any]?
    var webArea: AXUIElement?
    // The script bridge accepts 512 KiB of metadata. Include the text summary and
    // observation-scoped IDs in the size estimate, leaving room for the tool envelope.
    var feedbackBytes = 0
    let feedbackBudget = 384 * 1024
    func visit(_ element: AXUIElement, _ path: [Int], _ parents: [String], resuming: Bool) throws {
        if path.count > 32 || path.map(String.init).joined(separator: ".").utf8.count > 128 {
            scan.incomplete = true
            return
        }
        let identities = parents + [String(CFHash(element))]
        AXUIElementSetMessagingTimeout(element, 0.1)
        if resuming, let start {
            guard identities.last == start.identities[path.count] else { try fail("窗口内容已变化，请重新观察", "stale_cursor") }
            if path.count < start.path.count {
                let index = start.path[path.count]
                let children = axChildren(element, scan)
                guard children.indices.contains(index) else { try fail("窗口续读位置已变化，请重新观察", "stale_cursor") }
                for i in index..<children.count {
                    try visit(children[i], path + [i], identities, resuming: i == index)
                    if next != nil { break }
                }
                return
            }
        }
        if nodes.count >= maxElements || scan.expired {
            next = ["path": path, "identities": identities]
            return
        }
        let incompleteBefore = scan.incomplete
        var node = axNode(element, path, scan)
        if webArea == nil && node["role"] as? String == "AXWebArea" { webArea = element }
        let children = axChildren(element, scan)
        if scan.expired {
            // The whole node will be read again on the next page.
            scan.incomplete = incompleteBefore
            next = ["path": path, "identities": identities]
            return
        }
        if let parent = node["parentId"] as? String, !emitted.contains(parent) { node.removeValue(forKey: "parentId") }
        let parts = [node["role"] as? String ?? "", node["name"] as? String ?? "", node["value"] as? String ?? ""].filter { !$0.isEmpty }
        let line = parts.joined(separator: " · ")
        let visible = node.filter { $0.key != "identity" && $0.key != "path" && $0.key != "fingerprint" }
        let idPrefixes = node["parentId"] == nil ? 37 : 74
        let bytes = try JSONSerialization.data(withJSONObject: [visible, line]).count + idPrefixes
        if !nodes.isEmpty && feedbackBytes + bytes > feedbackBudget {
            scan.incomplete = incompleteBefore
            next = ["path": path, "identities": identities]
            return
        }
        feedbackBytes += bytes
        if let key = node["elementId"] as? String { emitted.insert(key) }
        nodes.append(node)
        lines.append(line)
        for (index, child) in children.enumerated() {
            try visit(child, path + [index], identities, resuming: false)
            if next != nil { break }
        }
    }
    try visit(root, [], [], resuming: start != nil)
    let pageState = webContentState(root, frame: frame, observedArea: webArea, browser: isBrowser(target.bundle))
    let readAt = observationTimestamp()
    var tree: [String: Any] = ["elements": nodes, "available": true, "incomplete": scan.incomplete, "truncated": next != nil || scan.incomplete]
    if let next { tree["next"] = next }
    var snapshot: [String: Any] = ["text": String(lines.joined(separator: "\n").prefix(16_000)), "tree": tree, "readAt": readAt]
    snapshot["pageLoadState"] = pageState
    return snapshot
}
func resolveAXElement(_ root: AXUIElement, _ snapshot: [String: Any]) throws -> AXUIElement {
    guard let path = snapshot["path"] as? [Int], path.count <= 32,
          let identity = snapshot["identity"] as? String, let fingerprint = snapshot["fingerprint"] as? String else {
        try fail("控件观察凭据无效，请重新观察", "stale_element")
    }
    var element = root
    for index in path {
        let children = axChildren(element)
        guard index >= 0, index < children.count else { try fail("控件树已改变，请重新观察", "stale_element") }
        element = children[index]
    }
    let current = axNode(element, path)
    guard current["identity"] as? String == identity, current["fingerprint"] as? String == fingerprint else {
        try fail("控件身份或状态已改变，请重新观察", "stale_element")
    }
    return element
}
let keySymbols = ["Meta": "⌘", "Control": "⌃", "Alt": "⌥", "Shift": "⇧"]
let keyCodes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8,
    "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
    "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26,
    "8": 28, "0": 29, "o": 31, "u": 32, "i": 34, "p": 35, "l": 37, "j": 38,
    "k": 40, "n": 45, "m": 46, "Enter": 36, "Tab": 48, "Backspace": 51,
    "Escape": 53, "Home": 115, "PageUp": 116, "Delete": 117, "End": 119,
    "PageDown": 121, "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126
]
func postKey(_ code: CGKeyCode, _ flags: CGEventFlags, _ pid: pid_t, text: String? = nil) throws {
    guard let down = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: false) else {
        try fail("无法创建键盘事件")
    }
    down.flags = flags; up.flags = flags
    if let text = text {
        let units = Array(text.utf16)
        units.withUnsafeBufferPointer { buffer in
            down.keyboardSetUnicodeString(stringLength: units.count, unicodeString: buffer.baseAddress!)
            up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: buffer.baseAddress!)
        }
    }
    inputDispatchStatus = "sent"
    down.postToPid(pid); up.postToPid(pid)
}
@MainActor func openInstalledApp(_ request: [String: Any]) async throws -> [String: Any] {
    guard let name = request["app"] as? String, !name.isEmpty, name.count <= 256,
          name.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:").union(.controlCharacters)) == nil,
          let activate = request["activate"] as? Bool else { try fail("应用名称无效", "invalid_argument") }
    let blocked = controlBlockReason()
    if !blocked.isEmpty { try fail(blocked) }
    let workspace = NSWorkspace.shared
    // Launch Services still exposes its installed-app lookup by display name through fullPath.
    let url = workspace.urlForApplication(withBundleIdentifier: name)
        ?? workspace.fullPath(forApplication: name).map { URL(fileURLWithPath: $0) }
    guard let url, url.isFileURL, url.pathExtension.lowercased() == "app",
          let bundle = Bundle(url: url)?.bundleIdentifier else { try fail("找不到已安装的应用 " + name, "app_not_found") }
    let running = workspace.runningApplications.first {
        !$0.isTerminated && $0.bundleIdentifier == bundle && $0.bundleURL?.standardizedFileURL == url.standardizedFileURL
    }
    let app: NSRunningApplication
    if let running, !activate {
        app = running
    } else {
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.activates = activate
        configuration.addsToRecentItems = false
        inputDispatchStatus = "unknown"
        app = try await workspace.openApplication(at: url, configuration: configuration)
        inputDispatchStatus = "sent"
    }
    let pid = Int(app.processIdentifier)
    return ["pid": pid, "application": app.localizedName ?? name, "bundleId": bundle,
            "alreadyRunning": running != nil, "dispatchStatus": inputDispatchStatus,
            "windows": windows().filter { $0["pid"] as? Int == pid }]
}

// Only use a hit from the selected window. A descendant may expose its window directly or via AXParent.
func backgroundClick(_ application: AXUIElement, _ root: AXUIElement?, _ point: CGPoint, right: Bool,
                     beforeDispatch: () throws -> Void) throws {
    let unavailable = "此位置没有可在后台执行的点击动作。可使用控件动作，网页可使用 browser_handoff。"
    var hit: AXUIElement?
    guard let root, AXUIElementCopyElementAtPosition(application, Float(point.x), Float(point.y), &hit) == .success,
          var element = hit else { try fail(unavailable, "background_input_unavailable") }
    var path = [AXUIElement]()
    var belongs = false
    for _ in 0..<64 {
        if CFEqual(element, root) { belongs = true; break }
        let role = axAttribute(element, kAXRoleAttribute) as? String
        if role == kAXWindowRole || role == kAXApplicationRole || path.contains(where: { CFEqual($0, element) }) { break }
        if let owner = axAttribute(element, kAXWindowAttribute) {
            guard CFEqual(owner, root) else { try fail(unavailable, "background_input_unavailable") }
            belongs = true
        }
        path.append(element)
        guard let parent = axAttribute(element, kAXParentAttribute), CFGetTypeID(parent) == AXUIElementGetTypeID() else { break }
        element = parent as! AXUIElement
    }
    guard belongs else { try fail(unavailable, "background_input_unavailable") }
    let action = right ? kAXShowMenuAction : kAXPressAction
    for control in path {
        let role = axAttribute(control, kAXRoleAttribute) as? String
        guard role != "AXSecureTextField", axAttribute(control, kAXSubroleAttribute) as? String != "AXSecureTextField",
              axAttribute(control, kAXEnabledAttribute) as? Bool != false else { break }
        var names: CFArray?
        if AXUIElementCopyActionNames(control, &names) == .success, (names as? [String])?.contains(action) == true {
            try beforeDispatch()
            inputDispatchStatus = "unknown"
            guard AXUIElementPerformAction(control, action as CFString) == .success else {
                try fail("后台控件未确认点击结果，请重新观察", "native_action_failed")
            }
            inputDispatchStatus = "sent"
            return
        }
        if role == kAXTextAreaRole || role == kAXTextFieldRole {
            var position = point, range = CFRange(), value: CFTypeRef?, settable = DarwinBoolean(false)
            // Setting a range does not change the key receiver. A later type must reach this same editor.
            guard !right, let editor = axAttribute(application, kAXFocusedUIElementAttribute),
                  CFEqual(editor, control), let location = AXValueCreate(.cgPoint, &position),
                  AXUIElementIsAttributeSettable(control, kAXSelectedTextRangeAttribute as CFString, &settable) == .success,
                  settable.boolValue,
                  AXUIElementCopyParameterizedAttributeValue(control, kAXRangeForPositionParameterizedAttribute as CFString,
                                                             location, &value) == .success,
                  let value, CFGetTypeID(value) == AXValueGetTypeID(),
                  AXValueGetValue(value as! AXValue, .cfRange, &range), range.location >= 0 else { break }
            range.length = 0
            guard let caret = AXValueCreate(.cfRange, &range) else { break }
            try beforeDispatch()
            inputDispatchStatus = "unknown"
            guard AXUIElementSetAttributeValue(control, kAXSelectedTextRangeAttribute as CFString, caret) == .success else {
                try fail("编辑器未确认插入点位置，请重新观察", "native_action_failed")
            }
            inputDispatchStatus = "sent"
            return
        }
        // A label or icon can delegate to its actionable parent. Never climb out of a document or scroll area.
        if ["AXWebArea", "AXScrollArea", "AXCanvas"].contains(role ?? "") { break }
    }
    try fail(unavailable, "background_input_unavailable")
}

// Hash the exact PNG bytes used by the image archive so the compared frames use the same imageHash as the caller.
private struct WindowScreenshot {
    let data: Data
    let width: Int
    let height: Int
    let frame: CGRect
    let title: String?
    let receivedAt: String
    let digest: String
}

@available(macOS 14.0, *)
private func windowScreenshot(_ target: WindowTarget) async throws -> WindowScreenshot {
    try Task.checkCancellation()
    let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    let (window, _, frame) = try target.captureWindow(in: content)
    let configuration = SCStreamConfiguration()
    let scale = min(1, 1800 / max(frame.width, frame.height))
    configuration.width = max(1, Int(frame.width * scale))
    configuration.height = max(1, Int(frame.height * scale))
    configuration.showsCursor = false
    configuration.ignoreShadowsSingleWindow = true
    let image = try await SCScreenshotManager.captureImage(contentFilter: SCContentFilter(desktopIndependentWindow: window), configuration: configuration)
    let receivedAt = observationTimestamp()
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data, UTType.png.identifier as CFString, 1, nil) else {
        try fail("无法编码截图")
    }
    CGImageDestinationAddImage(destination, image, nil)
    guard CGImageDestinationFinalize(destination) else { try fail("截图编码失败") }
    let png = data as Data
    return WindowScreenshot(data: png, width: image.width, height: image.height, frame: frame, title: window.title,
                            receivedAt: receivedAt, digest: SHA256.hash(data: png).map { String(format: "%02x", $0) }.joined())
}

@available(macOS 14.0, *)
private func windowObservation(_ target: WindowTarget, maxElements: Int, start: AXPageAnchor?,
                               sampling: [String: Any]?) async throws -> [String: Any] {
    if AXIsProcessTrusted() { await requestManualAccessibility(target.pid) }
    let clock = ContinuousClock(), started = clock.now
    let before = sampling?["beforeAction"] as? String
    let deadline = started + (before == nil ? .milliseconds(900) : .seconds(7))
    var shot = try await windowScreenshot(target)
    var previousHash: String?
    var ax: [String: Any]
    while true {
        try Task.checkCancellation()
        ax = try accessibilitySnapshot(target, shot.frame, maxElements: maxElements, start: start)
        guard sampling != nil else { break }
        let page = ax["pageLoadState"] as? String
        if before != nil && (page == "loading" || page == "empty") && clock.now < deadline {
            // While a loading screen is up, poll only its AX body. Capture a fresh pair when it changes
            // or the budget expires, without repeatedly encoding PNGs and scanning the entire window.
            repeat {
                try await clock.sleep(until: min(deadline, clock.now + .milliseconds(450)))
                guard clock.now < deadline, let root = windowElement(target.pid, shot.frame) else { break }
                let state = webContentState(root, frame: shot.frame, observedArea: nil, browser: isBrowser(target.bundle))
                if state != "loading" && state != "empty" { break }
            } while clock.now < deadline
            shot = try await windowScreenshot(target)
            continue
        }
        let sampleTime = clock.now
        // Keep AX between consecutive screenshots. Even a ready AX tree can precede the first painted body.
        try await clock.sleep(for: .milliseconds(220))
        let next = try await windowScreenshot(target)
        previousHash = shot.digest
        let same = next.digest == shot.digest && next.frame == shot.frame
        shot = next
        let hasContent = page == nil || page == "content_present"
        let expired = clock.now >= deadline
        // A delayed action may leave its original page still and readable. Give it the full budget to start.
        let actionable = before == nil || (next.digest != before && sampleTime - started >= .seconds(1)) || expired
        if same && hasContent && actionable { break }
        if expired {
            if !same {
                ax = try accessibilitySnapshot(target, shot.frame, maxElements: maxElements, start: start)
                previousHash = nil
            }
            break
        }
    }
    try Task.checkCancellation()
    var result: [String: Any] = ["width": shot.width, "height": shot.height, "image": shot.data.base64EncodedString(),
            "screenshotReceivedAt": shot.receivedAt, "pixelDigest": shot.digest,
            "frame": ["x": shot.frame.minX, "y": shot.frame.minY, "width": shot.frame.width, "height": shot.frame.height],
            "accessibilityText": ax["text"] ?? "", "accessibility": ax["tree"] ?? [:]]
    result["previousImageHash"] = previousHash
    result["pageLoadState"] = ax["pageLoadState"]
    result["accessibilityReadAt"] = ax["readAt"]
    result["windowTitle"] = shot.title
    return result
}

@main @MainActor struct Helper {
    static func main() async {
        if CommandLine.arguments.dropFirst().first == "--cursor-host" {
            runCursorHost()
            return
        }
        if CommandLine.arguments.dropFirst().first == "--capture-host" {
            if #available(macOS 15.2, *) { runCaptureHost(); return }
            exit(1)
        }
        NSApplication.shared.setActivationPolicy(.prohibited)
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            guard input.count <= 128 * 1024,
                  let request = try JSONSerialization.jsonObject(with: input) as? [String: Any] else {
                try fail("无效请求")
            }
            let result = try await execute(request)
            let data = try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys])
            FileHandle.standardOutput.write(data)
        } catch {
            let message = (error as? Failure)?.message ?? error.localizedDescription
            let failure = error as? Failure
            let data = try! JSONSerialization.data(withJSONObject: ["error": message, "errorCode": failure?.code ?? "native_rejected",
                "dispatchStatus": failure?.dispatchStatus ?? inputDispatchStatus])
            FileHandle.standardOutput.write(data)
            exit(1)
        }
    }
    static func execute(_ request: [String: Any]) async throws -> [String: Any] {
        if request["operation"] as? String == "open-app" { return try await openInstalledApp(request) }
        // A running older browser receiver can still issue the original one-shot cue during an upgrade.
        if request["operation"] as? String == "browser-cursor", let bounds = request["bounds"] as? [String: CGFloat],
           let left = bounds["left"], let top = bounds["top"], let width = bounds["width"], let height = bounds["height"] {
            NSApp.setActivationPolicy(.accessory)
            let point = windowCursorPoint(CGRect(x:left, y:top, width:width, height:height))
            let panel = showAgentCursor(at: point)
            defer { panel?.orderOut(nil) }
            try await Task.sleep(nanoseconds:1_500_000_000)
            return ["shown":panel != nil]
        }
        if request["operation"] as? String == "status" {
            let supported: Bool
            if #available(macOS 14.0, *) { supported = true } else { supported = false }
            let blocked = controlBlockReason()
            let canPick: Bool
            if #available(macOS 15.2, *) { canPick = true } else { canPick = false }
            return ["available": supported, "sharingPickerAvailable": canPick, "screenRecording": CGPreflightScreenCaptureAccess(),
                    "accessibility": AXIsProcessTrusted(), "windows": windows(),
                    "controlAvailable": blocked.isEmpty, "secureInput": IsSecureEventInputEnabled(),
                    "postEventAccess": CGPreflightPostEventAccess(),
                    "reason": supported ? blocked : "Computer Use 截图需要 macOS 14 或更高版本"]
        }
        if request["operation"] as? String == "permissions" {
            guard let permission = request["permission"] as? String,
                  ["screenRecording", "accessibility"].contains(permission) else { try fail("无效系统权限请求") }
            if permission == "screenRecording" {
                if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            } else if !AXIsProcessTrusted() {
                _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary)
            } else if !CGPreflightPostEventAccess() {
                _ = CGRequestPostEventAccess()
            }
            // The host reads fresh status before it treats a request as granted.
            return ["requested": true]
        }
        if request["operation"] as? String == "observe" {
            let target = try WindowTarget(request)
            let maxElements = request["maxElements"] as? Int ?? 200
            guard (1...1200).contains(maxElements) else { try fail("无效的 AX 元素上限", "invalid_argument") }
            guard CGPreflightScreenCaptureAccess() else { try fail("需要屏幕录制权限") }
            guard #available(macOS 14.0, *) else { try fail("需要 macOS 14 或更高版本") }
            let start = AXPageAnchor(request["start"])
            if request["start"] != nil && start == nil { try fail("无效的续读位置", "invalid_argument") }
            return try await windowObservation(target, maxElements: maxElements, start: start, sampling: request["sampling"] as? [String: Any])
        }
        let (app, windowID, frame) = try checkTarget(request)
        guard request["operation"] as? String == "act", AXIsProcessTrusted(),
              let action = request["action"] as? [String: Any], let type = action["type"] as? String,
              let captured = request["frame"] as? [String: Any],
              let old = captured["frame"] as? [String: CGFloat],
              old["x"] == frame.minX, old["y"] == frame.minY,
              old["width"] == frame.width, old["height"] == frame.height else {
            try fail("需要辅助功能权限，且窗口位置和尺寸必须与最近观察一致")
        }
        let blocked = controlBlockReason()
        if !blocked.isEmpty { try fail(blocked) }
        try refuseWhileHumanActive(app, activating: type == "activate", "用户正在操作电脑，这一步没有发出；等几秒后重新观察再试")
        let targetElement = windowElement(app.processIdentifier, frame)
        NSApp.setActivationPolicy(.accessory)
        var cursor: NSPanel?
        defer { cursor?.orderOut(nil) }
        func indicate(_ point: CGPoint, label: String = "Agent") {
            if request["sessionCursor"] as? Bool == true {
                if let data = try? JSONSerialization.data(withJSONObject: ["x":point.x,"y":point.y,"label":label]) {
                    FileHandle.standardError.write(Data("cursor ".utf8) + data + Data([10]))
                }
            } else {
                cursor = showAgentCursor(at: point, label: label)
            }
        }
        if type == "activate" {
            inputDispatchStatus = "unknown"
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier || app.activate(options: []) else { try fail("无法激活目标应用，请确认桌面已解锁") }
            for _ in 0..<20 {
                if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier { break }
                try await Task.sleep(nanoseconds: 25_000_000)
            }
            guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier else { try fail("目标应用未获得前台焦点，请重新观察") }
            if let targetElement = targetElement,
               AXUIElementPerformAction(targetElement, kAXRaiseAction as CFString) != .success {
                try fail("无法激活目标窗口")
            }
            inputDispatchStatus = "sent"
            indicate(windowCursorPoint(frame))
        } else if type == "press" || type == "confirm" || type == "set_value" {
            guard let root = targetElement, let snapshot = request["element"] as? [String: Any],
                  snapshot["elementId"] as? String == action["elementId"] as? String else {
                try fail("需要最近观察中的辅助功能控件", "stale_element")
            }
            let element = try resolveAXElement(root, snapshot)
            let current = axNode(element, snapshot["path"] as? [Int] ?? [])
            guard current["enabled"] as? Bool == true, (current["actions"] as? [String] ?? []).contains(type) else {
                try fail("控件未启用或不支持此动作", "element_unavailable")
            }
            try ensureWindowTarget(request, windowID, frame)
            let point = elementCenter(element).flatMap { frame.contains($0) ? $0 : nil }
            indicate(point ?? windowCursorPoint(frame), label: type == "set_value" ? "Agent" : "")
            if type == "press" || type == "confirm" {
                inputDispatchStatus = "unknown"
                guard AXUIElementPerformAction(element, (type == "confirm" ? kAXConfirmAction : kAXPressAction) as CFString) == .success else {
                    try fail("辅助功能按下动作未确认，请重新观察；不能自动重发", "native_action_failed")
                }
            } else {
                guard let value = action["value"] as? String, !value.contains("\0"), value.utf8.count <= 16_384 else { try fail("控件值不合法", "invalid_argument") }
                inputDispatchStatus = "unknown"
                guard AXUIElementSetAttributeValue(element, kAXValueAttribute as CFString, value as CFString) == .success else {
                    try fail("辅助功能设置值未确认，请重新观察；不能自动重发", "native_action_failed")
                }
            }
            inputDispatchStatus = "sent"
        } else if type == "click" {
            guard let x = action["x"] as? CGFloat, let y = action["y"] as? CGFloat,
                  let width = captured["width"] as? CGFloat, let height = captured["height"] as? CGFloat,
                  width > 0, height > 0, x >= 0, y >= 0, x < width, y < height,
                  let button = action["button"] as? String, ["left", "right"].contains(button) else { try fail("点击坐标不合法") }
            let expected = CGPoint(x: x * frame.width / width, y: y * frame.height / height)
            let right = button == "right"
            try ensureWindowTarget(request, windowID, frame)
            let screenPoint = CGPoint(x: frame.minX + expected.x, y: frame.minY + expected.y)
            let appAX = AXUIElementCreateApplication(app.processIdentifier)
            func targetIsKey() -> Bool {
                guard NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier,
                      let targetElement, let focused = axAttribute(appAX, kAXFocusedWindowAttribute) else { return false }
                return CFEqual(focused, targetElement)
            }
            if targetIsKey() {
                guard let screen = NSScreen.screens.first else { try fail("没有可用的桌面坐标系") }
                // A window-bound CGEvent uses top-left local coordinates. The helper
                // does not own that NSWindow, so NSEvent.cgEvent only applies the
                // main screen's Y flip; compensate before constructing the event.
                let location = CGPoint(x: x * frame.width / width, y: screen.frame.maxY - y * frame.height / height)
                // AppKit encodes the receiving window and its local coordinates. Bare
                // CG mouse events posted to a PID arrive with windowNumber=0 and are
                // visible to event monitors without reaching the intended control.
                guard let down = NSEvent.mouseEvent(with: right ? .rightMouseDown : .leftMouseDown, location: location,
                                                   modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                   windowNumber: Int(windowID), context: nil, eventNumber: 0, clickCount: 1, pressure: 1)?.cgEvent,
                      let up = NSEvent.mouseEvent(with: right ? .rightMouseUp : .leftMouseUp, location: location,
                                                 modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                 windowNumber: Int(windowID), context: nil, eventNumber: 0, clickCount: 1, pressure: 0)?.cgEvent else { try fail("无法创建鼠标事件") }
                guard abs(down.location.x - expected.x) < 0.01, abs(down.location.y - expected.y) < 0.01,
                      abs(up.location.x - expected.x) < 0.01, abs(up.location.y - expected.y) < 0.01 else {
                    try fail("系统无法建立目标窗口的点击坐标，请重新观察")
                }
                try ensureWindowTarget(request, windowID, frame)
                guard targetIsKey() else {
                    try fail("前台窗口已切换，请重新观察", "target_changed")
                }
                indicate(screenPoint, label: "")
                inputDispatchStatus = "sent"
                down.postToPid(app.processIdentifier); up.postToPid(app.processIdentifier)
            } else {
                try backgroundClick(appAX, targetElement, screenPoint, right: right) {
                    try ensureWindowTarget(request, windowID, frame)
                    indicate(screenPoint, label: "")
                }
            }
        } else if type == "type" {
            guard let text = action["text"] as? String, !text.isEmpty, text.utf8.count <= 16_384 else { try fail("文本不合法") }
            // One character per key event. Web terminals such as xterm.js read each
            // keydown's key and re-read their hidden textarea when one event carries
            // several characters, which repeats and scrambles the text.
            try ensureKeyboardTarget(request, app, windowID, frame)
            indicate(windowCursorPoint(frame), label: "输入中")
            for (index, character) in text.enumerated() {
                if index % 32 == 0 {
                    try ensureKeyboardTarget(request, app, windowID, frame)
                    if index > 0 {
                        try refuseWhileHumanActive(app, activating: false, "用户开始操作这个窗口，输入在第 \(index) 个字后停下；重新观察后再决定")
                    }
                }
                try postKey(0, [], app.processIdentifier, text: String(character))
                try await Task.sleep(nanoseconds: 2_000_000)
            }
        } else if type == "key" {
            guard let keys = action["keys"] as? [String], keys.count <= 5,
                  let key = keys.first(where: { keyCodes[$0] != nil }), let code = keyCodes[key] else { try fail("按键不合法") }
            var flags: CGEventFlags = []
            if keys.contains("Meta") { flags.insert(.maskCommand) }
            if keys.contains("Control") { flags.insert(.maskControl) }
            if keys.contains("Alt") { flags.insert(.maskAlternate) }
            if keys.contains("Shift") { flags.insert(.maskShift) }
            try ensureKeyboardTarget(request, app, windowID, frame)
            indicate(windowCursorPoint(frame), label: keys.map { keySymbols[$0] ?? $0 }.joined(separator: " "))
            try postKey(code, flags, app.processIdentifier)
        } else { try fail("不支持的动作") }
        // Allow a bounded drain interval before this short-lived helper exits.
        try await Task.sleep(nanoseconds: cursor == nil ? 100_000_000 : 1_150_000_000)
        return ["completed": true, "dispatchStatus": "sent"]
    }
}

func ensureWindowTarget(_ request: [String: Any], _ windowID: UInt32, _ frame: CGRect) throws {
    let blocked = controlBlockReason()
    if !blocked.isEmpty { try fail(blocked) }
    let (_, currentID, currentFrame) = try checkTarget(request)
    guard currentID == windowID, currentFrame == frame else {
        try fail("输入期间目标窗口的位置和尺寸已变化，请重新观察")
    }
}

func ensureKeyboardTarget(_ request: [String: Any], _ app: NSRunningApplication, _ windowID: UInt32, _ frame: CGRect) throws {
    try ensureWindowTarget(request, windowID, frame)
    let application = AXUIElementCreateApplication(app.processIdentifier)
    guard let target = windowElement(app.processIdentifier, frame) else {
        try fail("无法唯一确定目标窗口的键盘接收方，请重新观察")
    }
    var focused: CFTypeRef?
    if AXUIElementCopyAttributeValue(application, kAXFocusedWindowAttribute as CFString, &focused) == .success,
       let focused = focused {
        guard CFEqual(focused, target) else { try fail("应用的键盘焦点在另一个窗口，请重新选择窗口") }
        return
    }
    // Some background apps expose only the focused control and its owning window.
    guard let field = axAttribute(application, kAXFocusedUIElementAttribute),
          CFGetTypeID(field) == AXUIElementGetTypeID(),
          let owner = axAttribute(field as! AXUIElement, kAXWindowAttribute), CFEqual(owner, target) else {
        try fail("不能确认应用内的键盘焦点，请使用观察到的控件或重新选择窗口")
    }
}

// The producer owns the stdin pipe for the lifetime of the session. There is no timer or event tap.
@MainActor func runCursorHost() {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    var panel: NSPanel?
    DispatchQueue.global(qos: .utility).async {
        while let line = readLine() {
            guard line.utf8.count <= 16384, let message = try? JSONSerialization.jsonObject(with: Data(line.utf8)) as? [String:Any] else { continue }
            DispatchQueue.main.async {
                let point: CGPoint
                let label: String
                if message["target"] != nil, let (_, _, frame) = try? checkTarget(message) {
                    point = windowCursorPoint(frame)
                    label = "Agent"
                } else if let bounds = message["bounds"] as? [String:CGFloat], let left = bounds["left"], let top = bounds["top"],
                          let width = bounds["width"], let height = bounds["height"] {
                    point = windowCursorPoint(CGRect(x:left, y:top, width:width, height:height))
                    label = "Agent"
                } else if let x = message["x"] as? CGFloat, let y = message["y"] as? CGFloat, let text = message["label"] as? String {
                    point = CGPoint(x:x,y:y)
                    label = String(text.prefix(100))
                } else { return }
                panel = showAgentCursor(at: point, label: label, reusing: panel)
            }
        }
        DispatchQueue.main.async { panel?.orderOut(nil); exit(0) }
    }
    app.run()
}
