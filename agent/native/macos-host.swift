import Foundation
import Security

// The personal Agent's native host on macOS. The Node service calls it to keep
// secrets in the login keychain; the keychain trusts this program's signature,
// so the secrets never sit in a file.
//
//   formicand-agent-host secret get <account>      prints the secret
//   formicand-agent-host secret set <account>      reads the secret from stdin
//   formicand-agent-host secret delete <account>
//
// Exit codes: 0 done, 2 usage, 3 no such secret, 1 any other failure.

let service = "Formicand Agent"

func fail(_ message: String, _ code: Int32 = 1) -> Never {
  FileHandle.standardError.write(Data((message + "\n").utf8))
  exit(code)
}

func failStatus(_ status: OSStatus) -> Never {
  if status == errSecItemNotFound { fail("没有这项密钥", 3) }
  let reason = SecCopyErrorMessageString(status, nil) as String? ?? "未知错误"
  fail("钥匙串操作失败（\(status)）：\(reason)")
}

func query(_ account: String) -> [String: Any] {
  [kSecClass as String: kSecClassGenericPassword,
   kSecAttrService as String: service,
   kSecAttrAccount as String: account]
}

func get(_ account: String) {
  var item = query(account)
  item[kSecReturnData as String] = true
  item[kSecMatchLimit as String] = kSecMatchLimitOne
  var result: CFTypeRef?
  let status = SecItemCopyMatching(item as CFDictionary, &result)
  guard status == errSecSuccess, let data = result as? Data else { failStatus(status) }
  FileHandle.standardOutput.write(data)
}

func set(_ account: String) {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  if data.isEmpty { fail("密钥不能为空") }
  let updated = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: data] as CFDictionary)
  if updated == errSecSuccess { return }
  guard updated == errSecItemNotFound else { failStatus(updated) }
  var item = query(account)
  item[kSecValueData as String] = data
  item[kSecAttrLabel as String] = service
  let added = SecItemAdd(item as CFDictionary, nil)
  guard added == errSecSuccess else { failStatus(added) }
}

func delete(_ account: String) {
  let status = SecItemDelete(query(account) as CFDictionary)
  guard status == errSecSuccess else { failStatus(status) }
}

@main
struct Host {
  static func main() {
    let args = Array(CommandLine.arguments.dropFirst())
    guard args.count == 3, args[0] == "secret", !args[2].isEmpty else {
      fail("用法：formicand-agent-host secret get|set|delete <名称>", 2)
    }
    switch args[1] {
    case "get": get(args[2])
    case "set": set(args[2])
    case "delete": delete(args[2])
    default: fail("用法：formicand-agent-host secret get|set|delete <名称>", 2)
    }
  }
}
