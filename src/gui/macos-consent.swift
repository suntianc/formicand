import Foundation
import Security
import CryptoKit
import LocalAuthentication

// The clear receipt is useful only with this user's Keychain and the backend that authenticated it.
enum WindowConsent {
    static func query(_ backend: String) -> [String: Any] {
        let context = LAContext()
        context.interactionNotAllowed = true
        return [kSecClass as String: kSecClassGenericPassword,
         kSecAttrService as String: "org.formicand.window-access.v2",
         kSecAttrAccount as String: backend,
         kSecUseAuthenticationContext as String: context]
    }
    static func digest(_ receipt: String) throws -> String {
        guard receipt.count == 64, receipt.allSatisfy({ $0.isHexDigit }) else { try fail("无效的窗口访问凭据") }
        return SHA256.hash(data: Data(receipt.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    static func write(_ backend:String, _ state:String, _ receipt:String) throws {
        let value = Data((state + ":" + (try digest(receipt))).utf8)
        var identity = query(backend)
        let update = SecItemUpdate(identity as CFDictionary, [kSecValueData: value] as CFDictionary)
        if update == errSecSuccess { return }
        guard update == errSecItemNotFound else { try fail("无法更新系统钥匙串中的窗口授权") }
        identity[kSecValueData as String] = value
        identity[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        guard SecItemAdd(identity as CFDictionary, nil) == errSecSuccess else { try fail("无法保存窗口访问授权") }
    }
    static func apply(_ operation: String, _ backend: String, _ receipt: String) throws -> [String:Any] {
        let committing = operation == "commit"
        let account = committing ? backend + ".pending" : backend
        var request = query(account)
        request[kSecReturnData as String] = true
        var data: CFTypeRef?
        let status = SecItemCopyMatching(request as CFDictionary, &data)
        if status == errSecItemNotFound {
            if committing { return try apply("check", backend, receipt) }
            return ["state":"absent"]
        }
        guard status == errSecSuccess, let bytes = data as? Data,
              let value = String(data: bytes, encoding: .utf8) else { try fail("系统钥匙串暂不可用") }
        let hash = try digest(receipt)
        if committing {
            guard value == "pending:" + hash else { return ["state":"absent"] }
            try write(backend, "active", receipt)
            let deleted = SecItemDelete(query(account) as CFDictionary)
            guard deleted == errSecSuccess || deleted == errSecItemNotFound else { try fail("无法提交本机窗口授权") }
            return ["state":"active"]
        }
        guard value == "active:" + hash || value == "paused:" + hash else { return ["state":"absent"] }
        let identity = query(backend) as CFDictionary
        if operation == "forget" {
            guard SecItemDelete(identity) == errSecSuccess else { try fail("无法撤销系统钥匙串中的窗口授权") }
            return ["state":"absent"]
        }
        if operation == "pause" {
            guard SecItemUpdate(identity, [kSecValueData:Data(("paused:" + hash).utf8)] as CFDictionary) == errSecSuccess else { try fail("无法保存窗口访问暂停状态") }
            return ["state":"paused"]
        }
        guard operation == "check" else { try fail("无效的授权操作") }
        return ["state":value.hasPrefix("active:") ? "active" : "paused"]
    }
}

private struct ConsentError: Error {
    let message: String
    let code: String
}
private func fail(_ message: String, _ code: String = "consent_unavailable") throws -> Never {
    throw ConsentError(message: message, code: code)
}

// Keep this executable independent of window capture, input and cursor updates.
@main struct ConsentHelper {
    static func main() async {
        do {
            let input = FileHandle.standardInput.readDataToEndOfFile()
            guard input.count <= 4096,
                  let request = try JSONSerialization.jsonObject(with: input) as? [String: Any],
                  let backend = request["backendId"] as? String, backend.count <= 80,
                  backend.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else {
                try fail("无效的授权请求", "invalid_argument")
            }
            let response = try await execute(request, backend)
            FileHandle.standardOutput.write(try JSONSerialization.data(withJSONObject: response))
        } catch {
            let failure = error as? ConsentError
            let data = try! JSONSerialization.data(withJSONObject: ["error": failure?.message ?? "窗口授权操作失败",
                "errorCode": failure?.code ?? "consent_unavailable", "dispatchStatus": "not_sent"])
            FileHandle.standardOutput.write(data)
            exit(1)
        }
    }
    static func execute(_ request: [String: Any], _ backend: String) async throws -> [String: Any] {
        if request["operation"] as? String == "window-consent",
           let receipt = request["receipt"] as? String,
           let action = request["action"] as? String {
            return try WindowConsent.apply(action, backend, receipt)
        }
        if request["operation"] as? String == "host-approval" {
            let context = LAContext()
            defer { context.invalidate() }
            let approved: Bool
            do {
                let reason = "允许 Formicand 后端 \(backend) 启用或恢复对所有应用窗口的控制"
                approved = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            } catch {
                try fail("本机身份验证未通过或已取消", "approval_denied")
            }
            guard approved else { try fail("本机身份验证未通过或已取消", "approval_denied") }
            if let receipt = request["receipt"] as? String {
                try WindowConsent.write(backend + ".pending", "pending", receipt)
            }
            return ["approved": true]
        }
        try fail("无效的授权操作", "invalid_argument")
    }
}
