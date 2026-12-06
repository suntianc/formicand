import AppKit
import ApplicationServices
import CoreGraphics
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
//   formicand-agent-menu               opens the window once started
//   formicand-agent-menu --background  only shows the icon (start at login)

let scheme = "formicand-agent-ui"

enum ServiceError: Error {
  case notRunning
  case failed(String)
}

/** The data home the Node service uses; keep in step with agent/home.ts. */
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
    let types = ["html": "text/html", "css": "text/css", "js": "text/javascript", "svg": "image/svg+xml"]
    respond(task, 200, (types[file.pathExtension] ?? "application/octet-stream") + "; charset=utf-8", data)
  }

  func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
    stopped.insert(ObjectIdentifier(task))
  }
}

/** Small things the page cannot do itself from a custom scheme. */
final class PageActions: NSObject, WKScriptMessageHandler {
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    switch action {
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

final class MenuApp: NSObject, NSApplicationDelegate, NSPopoverDelegate {
  private var statusItem: NSStatusItem!
  private let popover = NSPopover()
  private var webView: WKWebView!
  private let actions = PageActions()

  func applicationDidFinishLaunching(_ notification: Notification) {
    let executable = Bundle.main.executableURL!.resolvingSymlinksInPath()
    let pages = executable.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("window")
    let configuration = WKWebViewConfiguration()
    configuration.setURLSchemeHandler(PageHandler(root: pages), forURLScheme: scheme)
    configuration.userContentController.add(actions, name: "agent")
    webView = WKWebView(frame: NSRect(x: 0, y: 0, width: 420, height: 560), configuration: configuration)
    webView.load(URLRequest(url: URL(string: "\(scheme)://app/index.html")!))

    let controller = NSViewController()
    controller.view = webView
    popover.contentViewController = controller
    popover.contentSize = NSSize(width: 420, height: 560)
    popover.behavior = .transient
    popover.delegate = self

    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    let button = statusItem.button!
    let image = NSImage(systemSymbolName: "antenna.radiowaves.left.and.right", accessibilityDescription: "Formicand Agent")
    image?.isTemplate = true
    button.image = image
    button.toolTip = "Formicand Agent"
    button.target = self
    button.action = #selector(clicked)
    button.sendAction(on: [.leftMouseUp, .rightMouseUp])

    if !CommandLine.arguments.contains("--background") {
      // Wait a moment for the menu bar to place the icon before anchoring to it.
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.show() }
    }
  }

  @objc private func clicked() {
    if NSApp.currentEvent?.type == .rightMouseUp {
      let menu = NSMenu()
      menu.addItem(NSMenuItem(title: "退出菜单栏图标", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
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
