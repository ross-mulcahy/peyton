// Compiled into disposable, reviewed Mail builds only. Use the app's own
// account store, OAuth transport, IMAP requests and message decoder. No UI,
// logger, model, credential writes or fallback to demo data in this mode.
const entry = '        if let status = KeychainProbe.runIfRequested(CommandLine.arguments.dropFirst()) {';
const hook = String.raw`        if CommandLine.arguments.dropFirst().first == "--peyton-inbox-check" {
            guard CommandLine.arguments.count == 3 else { exit(64) }
            let app = NSApplication.shared
            _ = app.setActivationPolicy(.prohibited)
            Task { await InboxCheck.run(CommandLine.arguments[2]) }
            app.run()
            exit(1)
        }
`;

const adapter = String.raw`
#if !PEYTON_TESTING
import Security
import CryptoKit

private enum InboxCheck {
    // Use the registered app's document, CSP and navigation delegate. No
    // window, screenshots or sender code. Only fixed verdicts cross WebKit.
    @MainActor static func render(_ fragment: String) async {
        for width in [360, 900] {
            let config = WKWebViewConfiguration()
            config.websiteDataStore = .nonPersistent()
            config.defaultWebpagePreferences.allowsContentJavaScript = false
            let view = WKWebView(frame: CGRect(x: 0, y: 0, width: CGFloat(width), height: 640), configuration: config)
            let delegate = EmailWebView.Coordinator(didFail: { finish("render") }, observe: { _ in })
            view.navigationDelegate = delegate
            defer { delegate.active = false; view.stopLoading() }
            guard view.loadHTMLString(EmailWebView.document(fragment: fragment), baseURL: URL(string: "about:blank")) != nil else { finish("render") }
            let inspect = """
            (() => {
                const main = document.querySelector("body > main");
                if (!main || document.readyState !== "complete") return "wait";
                if (document.querySelector("img,iframe,script,form,object,embed,link,[src],[href]")) return "unsafe";
                if (!main.innerText.trim() || main.getBoundingClientRect().height <= 0) return "empty";
                if (document.documentElement.scrollWidth > innerWidth + 1) return "overflow";
                if (main.closest('[aria-hidden=true]') || [...main.querySelectorAll('h1,h2,h3,h4,h5,h6,[role=img],[role=link]')].some(e =>
                    e.getClientRects().length && !(e.getAttribute("aria-label") || e.innerText).trim())) return "accessibility";
                return "ok";
            })()
            """
            var ready = false
            for _ in 0..<120 {
                try? await Task.sleep(nanoseconds: 50_000_000)
                if view.isLoading { continue }
                let verdict: String = await withCheckedContinuation { continuation in
                    view.evaluateJavaScript(inspect, in: nil, in: .defaultClient) { result in
                        continuation.resume(returning: (try? result.get() as? String) ?? "render")
                    }
                }
                if verdict == "wait" { continue }
                guard verdict == "ok" else { finish(verdict) }
                ready = true
                break
            }
            if !ready { finish("render") }
        }
    }

    static func finish(_ state: String, _ tag: String = "-") -> Never {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "-"
        let line = "inbox-v2 \(version) \(state) \(tag)\n"
        FileHandle.standardOutput.write(Data(line.utf8))
        exit(state == "rendered" || state == "offline" ? 0 : 1)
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
        if challenge == "offline" {
            await render("<h1>Local check</h1><p>Body</p>")
            finish("offline")
        }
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
        enum PreviewError: Error { case oversized }
        func call<T: Decodable>(_ request: BackendRequest, _ attempt: Int, _ required: DiagnosticStage) async throws -> T {
            var observed = false, oversized = false
            let result: Result<T, BackendError> = await withCheckedContinuation { continuation in
                backend.request(request, attempt: attempt, onEvent: { event in
                    if event.stage == .previewSize && event.outcome == .limitExceeded { oversized = true }
                    if event.stage == required && event.outcome == .success { observed = true }
                }) { continuation.resume(returning: $0) }
            }
            if oversized && required == .previewFetch { throw PreviewError.oversized }
            let value = try result.get()
            guard observed else { finish("unverified") }
            return value
        }
        var stage = "connect"
        do {
            let mode: String = try await call(connection, 1, .inboxSelection)
            guard mode == "imap" else { finish("unverified") }
            var inbox = [Message]()
            for attempt in 2...3 {
                stage = attempt == 2 ? "load" : "refresh"
                inbox = try await call(
                    BackendRequest(action: "list", mailbox: "INBOX", requiresIMAP: true),
                    attempt, account.method == .google ? .inboxSync : .uidSearch)
            }
            stage = "preview"
            func read(_ message: Message, _ attempt: Int) async throws -> LoadedPreview {
                try await call(BackendRequest(action: "preview", uid: message.uid, mailbox: "INBOX", requiresIMAP: true),
                               attempt, .previewFetch)
            }
            var sample = [(Message, MessagePreview)]()
            for (index, message) in inbox.prefix(6).enumerated() {
                guard !sample.contains(where: { $0.0.uid == message.uid }) else { continue }
                let loaded: LoadedPreview
                do { loaded = try await read(message, 4 + index) }
                catch PreviewError.oversized { continue }
                guard case .formatted(let content) = loaded.preview else { continue }
                await render(content.html)
                sample.append((message, loaded.preview))
                if sample.count == 2 { break }
            }
            guard sample.count == 2 else { finish("insufficient") }
            stage = "navigation"
            let back = try await read(sample[0].0, 10)
            guard back.preview == sample[0].1, case .formatted(let returned) = back.preview else { finish(stage) }
            await render(returned.html)
            stage = "disconnect"
            let _: String = try await call(BackendRequest(action: "disconnect"), 11, .backendDisconnect)
        } catch let error as BackendError where error.rejectedSignIn { finish("sign-in") }
          catch { finish(stage) }
        // Per-pair equality only. Never persist an account identifier or tag.
        let key = SymmetricKey(data: Data(challenge.utf8))
        let tag = HMAC<SHA256>.authenticationCode(for: Data(account.username.lowercased().utf8), using: key)
        finish("rendered", Data(tag).base64EncodedString())
    }
}
#endif
`;

// Older Mail copies use the SwiftUI entry directly. Only the private
// per-build registration authorizes this separately fingerprinted variant.
const swiftUIEntry = '@main\n@MainActor\nstruct PeytonMail: App {';
const testMain =
  '@main\n@MainActor\nenum PeytonMailMain {\n    static func main() {\n' +
  hook +
  '        PeytonMail.main()\n    }\n}\n\n@MainActor\nstruct PeytonMail: App {';
// The opt-in image renderer preserves inert placeholders. Never opt in to
// downloads or use the user's sender preferences in a diagnostic preview.
const imageRenderer = 'static func document(fragment: String, showImages: Bool, demo: Bool = false)';
const blockedImages = adapter
  .replace('EmailWebView.document(fragment: fragment)', 'EmailWebView.document(fragment: fragment, showImages: false)')
  .replace('img,iframe,script', 'img:not([data-remote-src]),[srcset],iframe,script')
  .replace(
    'if (!main.innerText.trim()',
    'if ([...main.querySelectorAll("img")].some(e => e.currentSrc || e.getClientRects().length)) return "unsafe"; if (!main.innerText.trim()'
  );
export const inboxProtocol = [
  entry,
  hook,
  adapter,
  swiftUIEntry,
  testMain,
  imageRenderer,
  blockedImages,
  'per-build-v2'
];
export function instrumentBuild(source) {
  if (!source.includes(entry) && source.split(swiftUIEntry).length === 2)
    return appendAdapter(source.replace(swiftUIEntry, testMain));
  return instrumentInbox(source);
}
export function instrumentInbox(source) {
  if (source.split(entry).length !== 2 || source.includes('enum InboxCheck'))
    throw Error('Unsupported app entry point.');
  return appendAdapter(source.replace(entry, hook + entry));
}
function appendAdapter(source) {
  return (
    source.replace('private static func document(fragment:', 'fileprivate static func document(fragment:') +
    (source.includes(imageRenderer) ? blockedImages : adapter)
  );
}
