// Compiled into disposable, reviewed Mail builds only. Use the app's own
// account store, OAuth transport, IMAP requests and message decoder. No UI,
// logger, model, credential writes or fallback to demo data in this mode.
const entry = '        if let status = KeychainProbe.runIfRequested(CommandLine.arguments.dropFirst()) {';
const hook = String.raw`        if CommandLine.arguments.dropFirst().first == "--peyton-inbox-check" {
            guard CommandLine.arguments.count == 3 else { exit(64) }
            Task { await InboxCheck.run(CommandLine.arguments[2]) }
            dispatchMain()
        }
`;

const adapter = String.raw`
#if !PEYTON_TESTING
import Security
import CryptoKit

private enum InboxCheck {
    static func finish(_ state: String, _ tag: String = "-") -> Never {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "-"
        let line = "inbox-v1 \(version) \(state) \(tag)\n"
        FileHandle.standardOutput.write(Data(line.utf8))
        exit(state == "refreshed" || state == "offline" ? 0 : 1)
    }

    static func checkAccess(_ status: OSStatus) {
        switch status {
        case errSecSuccess: return
        case errSecInteractionNotAllowed: finish("interaction-required")
        case errSecAuthFailed: finish("access-denied")
        case errSecItemNotFound: finish("no-account")
        default: finish("keychain-error")
        }
    }

    @MainActor static func run(_ challenge: String) async -> Never {
        guard SecKeychainSetUserInteractionAllowed(false) == errSecSuccess else { finish("unsafe") }
        var allowed = DarwinBoolean(true)
        guard SecKeychainGetUserInteractionAllowed(&allowed) == errSecSuccess, !allowed.boolValue else {
            finish("unsafe")
        }
        if challenge == "offline" { finish("offline") }
        guard challenge.range(of: "^[0-9a-f]{64}$", options: .regularExpression) != nil else { finish("unsafe") }
        let operations = KeychainAccountStore.Operations(
            copyMatching: { query, result in
                let status = KeychainAccountStore.Operations.system.copyMatching(query, &result)
                checkAccess(status)
                return status
            },
            update: { _, _ in errSecInteractionNotAllowed },
            add: { _ in errSecInteractionNotAllowed }, delete: { _ in errSecInteractionNotAllowed })
        guard let account = try? await KeychainAccountStore(operations: operations).load() else {
            finish("keychain-error")
        }
        guard account.server.lowercased() == "imap.gmail.com", account.port == 993,
              !account.username.isEmpty, let secret = account.signInSecret, !secret.isEmpty else { finish("no-session") }
        let connection: BackendRequest
        switch account.method {
        case .google:
            guard let config = account.googleConfig else { finish("no-session") }
            do {
                let tokens = try await GoogleOAuth().refresh(config, refreshToken: secret)
                guard tokens.refreshToken == secret else { finish("rotation") }
                connection = account.connection(accessToken: tokens.accessToken)
            } catch GoogleSignInError.reauthorize { finish("sign-in") }
              catch { finish("oauth") }
        case .password:
            connection = account.connection(password: secret)
        }
        let backend = Backend()
        func call<T: Decodable>(_ request: BackendRequest, _ attempt: Int, _ required: DiagnosticStage) async throws -> T {
            var observed = false
            let result: Result<T, BackendError> = await withCheckedContinuation { continuation in
                backend.request(request, attempt: attempt, onEvent: { event in
                    if event.stage == required && event.outcome == .success { observed = true }
                }) { continuation.resume(returning: $0) }
            }
            let value = try result.get()
            guard observed else { finish("unverified") }
            return value
        }
        var stage = "connect"
        do {
            let mode: String = try await call(connection, 1, .inboxSelection)
            guard mode == "imap" else { finish("unverified") }
            for attempt in 2...3 {
                stage = attempt == 2 ? "load" : "refresh"
                let _: [Message] = try await call(
                    BackendRequest(action: "list", mailbox: "INBOX", requiresIMAP: true),
                    attempt, account.method == .google ? .inboxSync : .uidSearch)
            }
            stage = "disconnect"
            let _: String = try await call(BackendRequest(action: "disconnect"), 4, .backendDisconnect)
        } catch let error as BackendError where error.rejectedSignIn { finish("sign-in") }
          catch { finish(stage) }
        // Per-pair equality only. Never persist an account identifier or tag.
        let key = SymmetricKey(data: Data(challenge.utf8))
        let tag = HMAC<SHA256>.authenticationCode(for: Data(account.username.lowercased().utf8), using: key)
        finish("refreshed", Data(tag).base64EncodedString())
    }
}
#endif
`;

export const inboxProtocol = [entry, hook, adapter];
export function instrumentInbox(source) {
  if (source.split(entry).length !== 2 || source.includes('enum InboxCheck'))
    throw Error('Unsupported app entry point.');
  return source.replace(entry, hook + entry) + adapter;
}
