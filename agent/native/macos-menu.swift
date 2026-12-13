import AppKit
import ApplicationServices
import CoreGraphics
import ServiceManagement
import WebKit

// The personal Agent's menu bar icon on macOS. Clicking it opens the pairing
// window: a web page from dist/agent/window, shown in a popover. The page
// asks the service for data through this program, which forwards
// formicand-agent-ui://app/api/... to the service's local socket.
//
// It is a separate program from formicand-agent-host: the keychain trusts the
// exact code of the program that keeps the secrets, and the window changes
// far more often.
//
// Inside Formicand Queen.app it is the App's main program and also keeps the
// Node service running: it starts Contents/Resources/node/bin/node with the
// service from Contents/Resources/app, restarts it when it stops, stops it on
// quit, and opens at login through the system's login items. Run from a
// checkout (dist/agent/native) it only shows the icon and the window; the
// service is started by hand.
//
//   formicand-agent-menu               opens the window once started
//   formicand-agent-menu --background  only shows the icon

let scheme = "formicand-agent-ui"

enum ServiceError: Error {
  case notRunning
  case failed(String)
}

/** The data home the Node service uses; keep in step with agentHome in src/kit/link/local.ts. */
func agentHome() -> String {
  if let home = ProcessInfo.processInfo.environment["FORMICAND_AGENT_HOME"], !home.isEmpty {
    return URL(fileURLWithPath: home).standardizedFileURL.path
  }
  return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".formicand-agent").path
}

/** One HTTP request over the service's Unix socket; the service closes the connection after answering. */
func serviceRequest(method: String, path: String, body: Data) throws -> (Int, Data) {
  let socketPath = (agentHome() as NSString).appendingPathComponent("agent.sock")
  let fd = socket(AF_UNIX, SOCK_STREAM, 0)
  guard fd >= 0 else { throw ServiceError.failed("无法创建连接（\(errno)）") }
  defer { close(fd) }
  var timeout = timeval(tv_sec: 15, tv_usec: 0)
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
  var address = sockaddr_un()
  address.sun_family = sa_family_t(AF_UNIX)
  let pathBytes = Array(socketPath.utf8)
  guard pathBytes.count < MemoryLayout.size(ofValue: address.sun_path) else {
    throw ServiceError.failed("personal Agent 数据目录的路径太长")
  }
  withUnsafeMutableBytes(of: &address.sun_path) { raw in
    raw.copyBytes(from: pathBytes)
    raw[pathBytes.count] = 0
  }
  address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
  let connected = withUnsafePointer(to: &address) {
    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
      connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
    }
  }
  if connected != 0 {
    if errno == ECONNREFUSED || errno == ENOENT { throw ServiceError.notRunning }
    throw ServiceError.failed("连不上 personal Agent（\(errno)）")
  }
  let head = "\(method) \(path) HTTP/1.1\r\nHost: agent\r\nConnection: close\r\n"
    + "Content-Type: application/json\r\nContent-Length: \(body.count)\r\n\r\n"
  let request = Array(head.utf8) + Array(body)
  var sent = 0
  while sent < request.count {
    let written = request[sent...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
    guard written > 0 else { throw ServiceError.failed("发送请求失败（\(errno)）") }
    sent += written
  }
  var response = Data()
  var buffer = [UInt8](repeating: 0, count: 16384)
  while true {
    let count = read(fd, &buffer, buffer.count)
    if count == 0 { break }
    guard count > 0 else { throw ServiceError.failed("personal Agent 没有回应（\(errno)）") }
    response.append(buffer, count: count)
  }
  guard let split = response.range(of: Data("\r\n\r\n".utf8)),
    let head = String(data: response[..<split.lowerBound], encoding: .utf8)
  else { throw ServiceError.failed("personal Agent 的回应不完整") }
  let lines = head.components(separatedBy: "\r\n")
  let parts = lines[0].split(separator: " ")
  guard parts.count >= 2, let status = Int(parts[1]) else { throw ServiceError.failed("personal Agent 的回应无法识别") }
  if lines.contains(where: { $0.lowercased().hasPrefix("transfer-encoding:") }) {
    throw ServiceError.failed("personal Agent 的回应格式不支持")
  }
  return (status, response[split.upperBound...])
}

/** The folder holding dist/agent: Resources/app in the App, the checkout when run from dist/agent/native. */
func appRoot() -> URL {
  if Bundle.main.bundleURL.pathExtension == "app" {
    return Bundle.main.resourceURL!.appendingPathComponent("app")
  }
  let executable = Bundle.main.executableURL!.resolvingSymlinksInPath()
  return executable.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent()
}

/** Whether something answers on the service's socket. */
func serviceAnswers() -> Bool {
  do {
    _ = try serviceRequest(method: "GET", path: "/status", body: Data())
    return true
  } catch {
    return false
  }
}

/**
 * Keeps the App's own Node service running. It starts one only when nothing
 * answers on the socket, so a service started from the terminal is left
 * alone; a service that stops is started again after a wait that doubles up
 * to a minute and resets once it has run for a minute.
 */
/** The exit status with which the service asks the App to quit so an update can replace it (agent/update.ts). */
let updateExitCode: Int32 = 75

final class ServiceKeeper {
  let node: URL
  let entry: URL
  private var process: Process?
  private var stopping = false
  private var failures = 0
  private var startedAt = Date()
  private var timer: Timer?

  init?(root: URL) {
    guard Bundle.main.bundleURL.pathExtension == "app",
      let node = Bundle.main.resourceURL?.appendingPathComponent("node/bin/node"),
      FileManager.default.isExecutableFile(atPath: node.path)
    else { return nil }
    self.node = node
    self.entry = root.appendingPathComponent("dist/agent/cli.js")
  }

  func start() {
    ensureRunning()
    // A service started elsewhere may stop later; look again now and then.
    timer = Timer.scheduledTimer(withTimeInterval: 30, repeats: true) { [weak self] _ in self?.ensureRunning() }
  }

  /** Starts the service unless it, or another copy, is already up. */
  func ensureRunning() {
    guard !stopping, process == nil else { return }
    DispatchQueue.global(qos: .utility).async {
      let running = serviceAnswers()
      DispatchQueue.main.async { if !running { self.launch() } }
    }
  }

  private func logFile() -> FileHandle? {
    let logs = URL(fileURLWithPath: agentHome()).appendingPathComponent("logs")
    try? FileManager.default.createDirectory(
      at: logs, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let file = logs.appendingPathComponent("service.log")
    if !FileManager.default.fileExists(atPath: file.path) {
      FileManager.default.createFile(atPath: file.path, contents: nil, attributes: [.posixPermissions: 0o600])
    }
    let handle = try? FileHandle(forWritingTo: file)
    handle?.seekToEndOfFile()
    return handle
  }

  private func launch() {
    guard !stopping, process == nil else { return }
    let child = Process()
    child.executableURL = node
    // The App also stands in for Formicand's App as the browser extension's host when that is missing.
    child.arguments = [entry.path, "serve", "--browser-host"]
    child.currentDirectoryURL = URL(fileURLWithPath: agentHome()).deletingLastPathComponent()
    if let log = logFile() {
      child.standardOutput = log
      child.standardError = log
    }
    // The service replaces this App only when the App started it, and asks it to quit by its exit status.
    var environment = ProcessInfo.processInfo.environment
    environment["FORMICAND_AGENT_SUPERVISOR"] = "app"
    environment["FORMICAND_AGENT_APP_PID"] = String(ProcessInfo.processInfo.processIdentifier)
    child.environment = environment
    child.terminationHandler = { [weak self] ended in
      let updating = ended.terminationReason == .exit && ended.terminationStatus == updateExitCode
      DispatchQueue.main.async {
        if updating {
          // A detached script swaps in the new App once this one has quit, then opens it.
          self?.stopping = true
          NSApp.terminate(nil)
        } else {
          self?.stopped()
        }
      }
    }
    do {
      try child.run()
      process = child
      startedAt = Date()
    } catch {
      NSLog("\(appName)：无法启动服务：\(error.localizedDescription)")
      stopped()
    }
  }

  private func stopped() {
    process = nil
    guard !stopping else { return }
    failures = Date().timeIntervalSince(startedAt) > 60 ? 0 : failures + 1
    let wait = min(60.0, pow(2.0, Double(max(failures - 1, 0))))
    DispatchQueue.main.asyncAfter(deadline: .now() + wait) { self.ensureRunning() }
  }

  /** Stops the service it started and waits briefly for it to close its sessions. */
  func stop() {
    stopping = true
    timer?.invalidate()
    guard let child = process, child.isRunning else { return }
    child.terminate()
    let deadline = Date().addingTimeInterval(10)
    while child.isRunning && Date() < deadline { usleep(50_000) }
    if child.isRunning { kill(child.processIdentifier, SIGKILL) }
  }
}

func jsonError(_ message: String) -> Data {
  (try? JSONSerialization.data(withJSONObject: ["error": message])) ?? Data()
}

/** Serves the page's files and forwards its /api/ requests to the service. */
final class PageHandler: NSObject, WKURLSchemeHandler {
  let root: URL
  private var stopped = Set<ObjectIdentifier>()

  init(root: URL) {
    self.root = root.standardizedFileURL
  }

  private func respond(_ task: WKURLSchemeTask, _ status: Int, _ type: String, _ body: Data) {
    guard !stopped.contains(ObjectIdentifier(task)), let url = task.request.url else { return }
    let response = HTTPURLResponse(
      url: url, statusCode: status, httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": type, "Cache-Control": "no-store"])!
    task.didReceive(response)
    task.didReceive(body)
    task.didFinish()
  }

  func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
    guard let url = task.request.url else { return }
    let method = task.request.httpMethod ?? "GET"
    if url.path.hasPrefix("/api/") {
      let path = String(url.path.dropFirst(4)) + (url.query.map { "?\($0)" } ?? "")
      let body = task.request.httpBody ?? Data()
      DispatchQueue.global(qos: .userInitiated).async {
        let result: (Int, Data)
        do {
          result = try serviceRequest(method: method, path: path, body: body)
        } catch ServiceError.notRunning {
          result = (503, jsonError("personal Agent 没有运行"))
        } catch ServiceError.failed(let message) {
          result = (502, jsonError(message))
        } catch {
          result = (502, jsonError(error.localizedDescription))
        }
        DispatchQueue.main.async { self.respond(task, result.0, "application/json; charset=utf-8", result.1) }
      }
      return
    }
    if url.path == "/native/permissions" {
      let body = try! JSONSerialization.data(withJSONObject: [
        "accessibility": AXIsProcessTrusted(),
        "screenRecording": CGPreflightScreenCaptureAccess(),
      ])
      respond(task, 200, "application/json; charset=utf-8", body)
      return
    }
    let relative = url.path == "/" ? "index.html" : String(url.path.dropFirst())
    let file = root.appendingPathComponent(relative).standardizedFileURL
    guard file.path.hasPrefix(root.path + "/"), let data = try? Data(contentsOf: file) else {
      respond(task, 404, "text/plain; charset=utf-8", Data("没有这个文件".utf8))
      return
    }
    let types = [
      "html": "text/html", "css": "text/css", "js": "text/javascript", "svg": "image/svg+xml", "woff2": "font/woff2",
    ]
    respond(task, 200, (types[file.pathExtension] ?? "application/octet-stream") + "; charset=utf-8", data)
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
    stopped.insert(ObjectIdentifier(task))
  }
}

/** Small things the page cannot do itself from a custom scheme. */
final class PageActions: NSObject, WKScriptMessageHandler {
  var keeper: ServiceKeeper?

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    switch action {
    case "startService":
      keeper?.ensureRunning()
    case "copy":
      guard let text = body["text"] as? String else { return }
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(text, forType: .string)
    case "openSettings":
      let panes = [
        "accessibility": "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
        "screenRecording": "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
      ]
      guard let pane = body["pane"] as? String, let link = panes[pane], let url = URL(string: link) else { return }
      if pane == "screenRecording" { CGRequestScreenCaptureAccess() }
      NSWorkspace.shared.open(url)
    default:
      return
    }
  }
}

/// The App's name in the menu bar and its menu.
let appName = "Formicand Queen"

/// The menu bar icon: the crown of web/assets/brand/queen-icon.svg as one solid
/// line, drawn here so it stays sharp at any scale. A template image, so the
/// menu bar colours it.
func crownImage() -> NSImage {
  let image = NSImage(size: NSSize(width: 18, height: 18), flipped: true) { _ in
    // The drawing is laid out on the icon's 128 grid; this frame is 17...111 of it.
    let transform = NSAffineTransform()
    transform.scale(by: 18 / 94)
    transform.translateX(by: -17, yBy: -17)
    transform.concat()
    NSColor.black.set()
    for (x, y, r) in [(30.0, 46.0, 8.0), (64.0, 34.0, 11.0), (98.0, 46.0, 8.0)] {
      NSBezierPath(ovalIn: NSRect(x: x - r, y: y - r, width: r * 2, height: r * 2)).fill()
    }
    let outline = NSBezierPath()
    outline.move(to: NSPoint(x: 30, y: 46))
    for (x, y) in [(36.0, 94.0), (92.0, 94.0), (98.0, 46.0), (81.0, 70.0), (64.0, 34.0), (47.0, 70.0)] {
      outline.line(to: NSPoint(x: x, y: y))
    }
    outline.close()
    outline.lineWidth = 8
    outline.lineJoinStyle = .round
    outline.stroke()
    return true
  }
  image.isTemplate = true
  image.accessibilityDescription = appName
  return image
}

final class MenuApp: NSObject, NSApplicationDelegate, NSPopoverDelegate {
  private var statusItem: NSStatusItem!
  private let popover = NSPopover()
  private let preferredSize = NSSize(width: 436, height: 748)
  private var webView: WKWebView!
  private let actions = PageActions()
  private var keeper: ServiceKeeper?

  func applicationDidFinishLaunching(_ notification: Notification) {
    let root = appRoot()
    let pages = root.appendingPathComponent("dist/agent/window")
    keeper = ServiceKeeper(root: root)
    actions.keeper = keeper
    keeper?.start()
    let configuration = WKWebViewConfiguration()
    configuration.setURLSchemeHandler(PageHandler(root: pages), forURLScheme: scheme)
    configuration.userContentController.add(actions, name: "agent")
    webView = WKWebView(frame: NSRect(origin: .zero, size: preferredSize), configuration: configuration)
    webView.load(URLRequest(url: URL(string: "\(scheme)://app/index.html")!))

    let controller = NSViewController()
    controller.view = webView
    popover.contentViewController = controller
    popover.contentSize = preferredSize
    popover.behavior = .transient
    popover.delegate = self

    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let button = statusItem.button!
    button.image = crownImage()
    button.toolTip = appName
    button.target = self
    button.action = #selector(clicked)
    button.sendAction(on: [.leftMouseUp, .rightMouseUp])

    if keeper != nil {
      // The App opens at login without a window; the first start also turns that on and shows it.
      let defaults = UserDefaults.standard
      if !defaults.bool(forKey: "started") {
        defaults.set(true, forKey: "started")
        if SMAppService.mainApp.status == .notRegistered { try? SMAppService.mainApp.register() }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.show() }
      }
    } else if !CommandLine.arguments.contains("--background") {
      // Wait a moment for the menu bar to place the icon before anchoring to it.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.show() }
    }
  }

  /** Opening the App again from Finder or Launchpad shows the window. */
  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    show()
    return false
  }

  func applicationWillTerminate(_ notification: Notification) {
    keeper?.stop()
  }

  @objc private func toggleLogin() {
    do {
      if SMAppService.mainApp.status == .enabled {
        try SMAppService.mainApp.unregister()
      } else {
        try SMAppService.mainApp.register()
      }
    } catch {
      let alert = NSAlert()
      alert.messageText = "没能更改登录时启动"
      alert.informativeText = error.localizedDescription
      alert.runModal()
    }
  }

  @objc private func clicked() {
    if NSApp.currentEvent?.type == .rightMouseUp {
      let menu = NSMenu()
      if keeper != nil {
        let login = NSMenuItem(title: "登录时启动", action: #selector(toggleLogin), keyEquivalent: "")
        login.target = self
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
        menu.addItem(login)
        menu.addItem(.separator())
      }
      let quit = keeper == nil ? "退出菜单栏图标" : "退出 \(appName)"
      menu.addItem(NSMenuItem(title: quit, action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
      statusItem.menu = menu
      statusItem.button?.performClick(nil)
      statusItem.menu = nil
      return
    }
    if popover.isShown { popover.performClose(nil) } else { show() }
  }

  private func show() {
    guard let button = statusItem.button else { return }
    NSApp.activate(ignoringOtherApps: true)
    if let frame = (button.window?.screen ?? NSScreen.main)?.visibleFrame {
      // Leave room for the popover arrow on a small or scaled display.
      popover.contentSize = NSSize(width: min(preferredSize.width, frame.width - 16),
                                   height: min(preferredSize.height, frame.height - 32))
    }
    popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
    webView.evaluateJavaScript("window.agentShown?.()")
  }

  func popoverDidClose(_ notification: Notification) {
    webView.evaluateJavaScript("window.agentHidden?.()")
  }
}

@main
struct Menu {
  static func main() {
    let app = NSApplication.shared
    let delegate = MenuApp()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
  }
}
