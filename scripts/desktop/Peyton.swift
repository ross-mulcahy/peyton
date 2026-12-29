import AppKit
import WebKit
import UserNotifications
import Darwin

struct Release: Codable { let version: String; let build: Int }
struct Settings: Codable { var dataDirectory: String; var environmentFile: String?; var port: Int? }
struct ServiceStatus: Codable {
    let app: String; let dataDirectory: String; let pid: Int; let buildInfo: Release
    let active: Bool; let maintenance: Bool; let unreadCount: Int; let latestUpdateId: String?
}

@main
struct PeytonMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = PeytonDelegate()
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        app.run()
    }
}

final class PeytonDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, UNUserNotificationCenterDelegate {
    var window: NSWindow!
    var webView: WKWebView!
    var child: Process?
    var logHandle: FileHandle?
    var settings: Settings!
    var release: Release!
    var baseURL: URL!
    var supportURL: URL!
    var statusTimer: Timer?
    var lastUpdate: String?
    var firstStatus = true
    var quitting = false
    var ready = false
    var databaseIdentity: String?
    var crashes: [TimeInterval] = []
    var smokeRestart = false
    var smoke = CommandLine.arguments.contains("--smoke-test")
    var smokeDeadline: Timer?
    var isolated = false
    var credential: String?
    var workRoot: URL {
        if smoke { return URL(fileURLWithPath: settings.dataDirectory).deletingLastPathComponent() }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".peyton-work-instance")
    }
    let session = URLSession(configuration: .ephemeral)

    func applicationDidFinishLaunching(_ notification: Notification) {
        do {
            let resources = Bundle.main.resourceURL!
            release = try JSONDecoder().decode(Release.self, from: Data(contentsOf: resources.appendingPathComponent("app/build-info.json")))
            let environment = ProcessInfo.processInfo.environment
            let supportPath = smoke ? environment["PEYTON_SMOKE_SUPPORT_DIR"] : nil
            supportURL = supportPath.map { URL(fileURLWithPath: $0) } ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0].appendingPathComponent("Peyton")
            try FileManager.default.createDirectory(at: supportURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            let configURL = supportURL.appendingPathComponent("desktop.json")
            let defaultsURL = resources.appendingPathComponent("desktop-defaults.json")
            isolated = smoke ? CommandLine.arguments.contains("--smoke-work") : UserDefaults.standard.bool(forKey: "PeytonIsolatedWork")
            if smoke {
                guard let path = environment["PEYTON_SMOKE_DATA_DIR"], let port = Int(environment["PEYTON_SMOKE_PORT"] ?? "") else { throw error("Smoke tests require an isolated data directory and port.") }
                settings = Settings(dataDirectory: path, environmentFile: nil, port: port)
            } else if isolated {
                settings = Settings(dataDirectory: workRoot.appendingPathComponent("data").path, environmentFile: nil, port: 4311)
            } else {
                settings = try JSONDecoder().decode(Settings.self, from: Data(contentsOf: FileManager.default.fileExists(atPath: configURL.path) ? configURL : defaultsURL))
            }
            guard settings.dataDirectory.hasPrefix("/"), (1...65535).contains(settings.port ?? 4310) else { throw error("Choose an absolute existing workspace folder and valid port in desktop.json.") }
            settings.dataDirectory = canonical(settings.dataDirectory)
            guard FileManager.default.fileExists(atPath: URL(fileURLWithPath: settings.dataDirectory).appendingPathComponent("peyton.sqlite").path) else {
                if isolated { throw error("The existing Work database is missing. Restore your Work folder or choose the regular workspace in File. No new database was created.") }
                throw error("The existing workspace database could not be found at \(settings.dataDirectory). Peyton has not created an empty replacement. Use File → Choose Existing Workspace to locate your data folder.")
            }
            databaseIdentity = try currentDatabase()
            buildWindow()
            buildMenus()
            UNUserNotificationCenter.current().delegate = self
            if !smoke { showWindow(nil) }
            if smoke { smokeDeadline = Timer.scheduledTimer(withTimeInterval: 35, repeats: false) { _ in self.finishSmoke(false, "Timed out loading the desktop interface.") } }
            if isolated { startService(resources); return }
            fetchStatus { status in
                if let status = status { self.connect(status) }
                else { self.startService(resources) }
            }
        } catch { failure(error.localizedDescription) }
    }
    func canonical(_ path: String) -> String {
        guard let resolved = Darwin.realpath(path, nil) else { return path }
        defer { free(resolved) }; return String(cString: resolved)
    }
    func error(_ message: String) -> NSError { NSError(domain: "Peyton", code: 1, userInfo: [NSLocalizedDescriptionKey: message]) }
    func buildWindow() {
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 850), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        window.title = (isolated ? "Peyton · Isolated Work · v" : "Peyton · v") + "\(release.version) · Build \(release.build)"
        window.minSize = NSSize(width: 720, height: 560); window.center(); window.delegate = self
        window.isReleasedWhenClosed = false; window.setFrameAutosaveName("PeytonMainWindow")
        installWebView()
    }
    func installWebView() {
        webView?.navigationDelegate = nil
        webView?.uiDelegate = nil
        webView?.stopLoading()
        let config = WKWebViewConfiguration(); config.websiteDataStore = (smoke || isolated) ? .nonPersistent() : .default()
        webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = self; webView.uiDelegate = self
        window.contentView = webView
    }
    func buildMenus() {
        let menu = NSMenu()
        let appItem = NSMenuItem(); menu.addItem(appItem); let appMenu = NSMenu(); appItem.submenu = appMenu
        appMenu.addItem(withTitle: "About Peyton", action: #selector(about), keyEquivalent: "")
        appMenu.addItem(withTitle: "Enable Native Notifications…", action: #selector(enableNotifications), keyEquivalent: "")
        appMenu.addItem(.separator()); appMenu.addItem(withTitle: "Hide Peyton", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Peyton", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        let fileItem = NSMenuItem(); menu.addItem(fileItem); let file = NSMenu(title: "File"); fileItem.submenu = file
        file.addItem(withTitle: "Show Peyton", action: #selector(showWindow(_:)), keyEquivalent: "0")
        if !isolated { file.addItem(withTitle: "Back Up Now", action: #selector(backUp), keyEquivalent: "b") }
        file.addItem(withTitle: isolated ? "Use Regular Workspace Next Launch…" : "Set Up Isolated Work…", action: #selector(selectMode), keyEquivalent: "")
        file.addItem(withTitle: isolated ? "Show Work Projects" : "Show Workspace Folder", action: #selector(showWorkspace), keyEquivalent: "")
        if !isolated { file.addItem(withTitle: "Choose Existing Workspace…", action: #selector(chooseWorkspace), keyEquivalent: "") }
        file.addItem(withTitle: "Show Service Log", action: #selector(showLog), keyEquivalent: "")
        let editItem = NSMenuItem(); menu.addItem(editItem); let edit = NSMenu(title: "Edit"); editItem.submenu = edit
        for (title, action, key) in [("Undo", Selector(("undo:")), "z"), ("Cut", #selector(NSText.cut(_:)), "x"), ("Copy", #selector(NSText.copy(_:)), "c"), ("Paste", #selector(NSText.paste(_:)), "v"), ("Select All", #selector(NSText.selectAll(_:)), "a")] { edit.addItem(withTitle: title, action: action, keyEquivalent: key) }
        let viewItem = NSMenuItem(); menu.addItem(viewItem); let view = NSMenu(title: "View"); viewItem.submenu = view
        view.addItem(withTitle: "Reload Peyton", action: #selector(reload), keyEquivalent: "r")
        let windowItem = NSMenuItem(); menu.addItem(windowItem); let windows = NSMenu(title: "Window"); windowItem.submenu = windows
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        NSApplication.shared.windowsMenu = windows; NSApplication.shared.mainMenu = menu
    }
    @objc func showWindow(_ sender: Any?) { window?.makeKeyAndOrderFront(nil); NSApplication.shared.activate(ignoringOtherApps: true) }
    @objc func reload() { if ready { webView.reloadFromOrigin() } }
    @objc func about() { alert("Peyton", "v\(release?.version ?? "") · Build \(release?.build ?? 0)\nYour workspace is stored outside this app.\n\(settings?.dataDirectory ?? "")") }
    @objc func showWorkspace() { if let settings = settings { NSWorkspace.shared.open(isolated ? workRoot.appendingPathComponent("projects") : URL(fileURLWithPath: settings.dataDirectory)) } }
    @objc func showLog() { if let supportURL = supportURL { NSWorkspace.shared.activateFileViewerSelecting([supportURL.appendingPathComponent("service.log")]) } }
    func alert(_ title: String, _ detail: String) { let a = NSAlert(); a.messageText = title; a.informativeText = detail; a.addButton(withTitle: "OK"); a.runModal() }
    func failure(_ text: String) {
        if smoke { finishSmoke(false, text); return }
        if NSApplication.shared.mainMenu == nil { buildMenus() }
        alert("Peyton could not open", text + "\nYour workspace history has not been replaced.")
    }
    @objc func selectMode() {
        guard !smoke, let resources = Bundle.main.resourceURL else { return }
        let dialog = NSAlert()
        dialog.messageText = isolated ? "Return to the regular workspace?" : "Use Isolated Work on this account?"
        dialog.informativeText = isolated ? "Your Work files stay separate. Peyton will use the regular workspace on the next launch." : "Use a dedicated Mac account with no access to Personal files. Peyton will open a separate Work database on the next launch. It allows Anthropic only. Existing records and credentials stay in their current workspace."
        dialog.addButton(withTitle: isolated ? "Use Regular Next Launch" : "Use Isolated Work")
        dialog.addButton(withTitle: "Cancel")
        guard dialog.runModal() == .alertFirstButtonReturn else { return }
        if !isolated {
            let exists = FileManager.default.fileExists(atPath: workRoot.path)
            if !exists {
                guard !UserDefaults.standard.bool(forKey: "PeytonWorkInitialized") else {
                    alert("Missing Work folder", "Restore the previous Work folder before using this mode again."); return
                }
                let setup = Process()
                setup.executableURL = resources.appendingPathComponent("node/bin/node")
                setup.arguments = [resources.appendingPathComponent("app/scripts/work-instance.mjs").path, "--init"]
                setup.environment = ["HOME": FileManager.default.homeDirectoryForCurrentUser.path, "PATH": "/usr/bin:/bin"]
                do { try setup.run(); setup.waitUntilExit() } catch { failure(error.localizedDescription); return }
                guard setup.terminationStatus == 0 else { alert("Work setup stopped", "Could not initialize a private folder in this account."); return }
            }
            guard FileManager.default.fileExists(atPath: workRoot.appendingPathComponent("data/peyton.sqlite").path) else {
                alert("Missing Work database", "Restore your Work folder. No replacement database was created."); return
            }
            UserDefaults.standard.set(true, forKey: "PeytonWorkInitialized")
        }
        UserDefaults.standard.set(!isolated, forKey: "PeytonIsolatedWork")
        alert("Workspace selected", isolated ? "Reopen Peyton when work has finished." : "Reopen Peyton when work has finished. Place Work projects in \(workRoot.appendingPathComponent("projects").path).")
    }
    @objc func chooseWorkspace() {
        guard child == nil else { alert("Service is running", "Quit Peyton before switching workspaces. This prevents interrupting work or mixing histories."); return }
        let panel = NSOpenPanel(); panel.canChooseDirectories = true; panel.canChooseFiles = false; panel.allowsMultipleSelection = false; panel.message = "Select the existing Peyton data folder containing peyton.sqlite."
        if panel.runModal() == .OK, let url = panel.url {
            guard FileManager.default.fileExists(atPath: url.appendingPathComponent("peyton.sqlite").path) else { alert("No Peyton database found", "Choose the data folder containing peyton.sqlite. Nothing was changed."); return }
            do {
                let selected = Settings(dataDirectory: canonical(url.path), environmentFile: nil, port: settings?.port ?? 4310)
                let config = supportURL.appendingPathComponent("desktop.json")
                try JSONEncoder().encode(selected).write(to: config, options: .atomic)
                try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: config.path)
                alert("Workspace selected", "Quit and reopen Peyton to use this workspace. The folder has not been moved or copied.")
            } catch { failure(error.localizedDescription) }
        }
    }
    func fetchJSON(_ path: String, completion: @escaping ([String: Any]?) -> Void) {
        let url = URL(string: "http://127.0.0.1:\(settings.port ?? 4310)\(path)")!
        var request = URLRequest(url: url); request.timeoutInterval = 2
        if isolated {
            guard child?.isRunning == true, let credential else { completion(nil); return }
            request.setValue("Bearer " + credential, forHTTPHeaderField: "Authorization")
        }
        session.dataTask(with: request) { data, response, _ in
            let json = (response as? HTTPURLResponse)?.statusCode == 200 ? data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } : nil
            DispatchQueue.main.async { completion(json) }
        }.resume()
    }
    func fetchStatus(_ completion: @escaping (ServiceStatus?) -> Void) {
        fetchJSON(isolated ? "/api/work/status" : "/api/desktop/status") { json in
            completion(json.flatMap { try? JSONDecoder().decode(ServiceStatus.self, from: JSONSerialization.data(withJSONObject: $0)) })
        }
    }
    func connect(_ status: ServiceStatus) {
        if let process = child, !process.isRunning || Int(process.processIdentifier) != status.pid { failure("The service process changed. Reopen Peyton."); return }
        guard status.app == "peyton", status.dataDirectory == settings.dataDirectory else { failure("Another workspace is using this port. Close its local service first; Peyton will not open a different history."); return }
        guard status.buildInfo.version == release.version, status.buildInfo.build == release.build else { failure("An older or different Peyton service is running. Finish its active work, stop that service, then reopen this app. No running work was stopped."); return }
        if ready { return }; ready = true; window.subtitle = ""
        baseURL = URL(string: "http://127.0.0.1:\(settings.port ?? 4310)")!
        webView.load(URLRequest(url: baseURL))
        observe(status)
        statusTimer = Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { _ in self.fetchStatus { status in if let status = status { self.observe(status) } } }
    }
    func currentDatabase() throws -> String {
        let path = URL(fileURLWithPath: settings.dataDirectory).appendingPathComponent("peyton.sqlite").path
        let attrs = try FileManager.default.attributesOfItem(atPath: path)
        guard canonical(path) == path, attrs[.type] as? FileAttributeType == .typeRegular,
              let device = attrs[.systemNumber] as? NSNumber, let file = attrs[.systemFileNumber] as? NSNumber else {
            throw error("The selected workspace database is not a regular file.")
        }
        return "\(device):\(file)"
    }
    // Only restart a process we launched and authenticated. A normal stop,
    // a startup error or a change of workspace needs no automatic relaunch.
    func serviceExited(_ process: Process, resources: URL) {
        guard process === child, !quitting else { return }
        let verified = ready
        ready = false
        credential = nil
        statusTimer?.invalidate()
        try? logHandle?.close()
        logHandle = nil
        installWebView()
        let now = ProcessInfo.processInfo.systemUptime
        crashes.removeAll { now - $0 >= 600 }
        let unexpected = process.terminationStatus != 0 || process.terminationReason == .uncaughtSignal
        guard verified, unexpected || (smoke && smokeRestart && crashes.isEmpty), crashes.count < 3 else {
            failure("The local service stopped (code \(process.terminationStatus)). See File → Show Service Log. Reopen Peyton to retry.")
            return
        }
        let delay = [2.0, 10.0, 30.0][crashes.count]
        crashes.append(now)
        window.subtitle = "Restarting the local service…"
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
            guard !self.quitting, self.child === process else { return }
            self.child = nil
            self.startService(resources)
        }
    }
    func startService(_ resources: URL) {
        do {
            guard let databaseIdentity, try currentDatabase() == databaseIdentity else {
                throw error("The selected database has changed. Reopen Peyton to verify the workspace.")
            }
            let log = supportURL.appendingPathComponent("service.log")
            if !FileManager.default.fileExists(atPath: log.path) { FileManager.default.createFile(atPath: log.path, contents: nil, attributes: [.posixPermissions: 0o600]) }
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: log.path)
            logHandle = try FileHandle(forWritingTo: log); logHandle?.seekToEndOfFile()
            let process = Process(); process.executableURL = resources.appendingPathComponent("node/bin/node")
            var args = [resources.appendingPathComponent("app/scripts/desktop-server.mjs").path, "--data-dir", settings.dataDirectory, "--port", String(settings.port ?? 4310)]
            args += ["--database-identity", databaseIdentity]
            if isolated { args += ["--isolated-work"] }
            if let file = settings.environmentFile { args += ["--environment-file", file] }
            process.arguments = args; process.currentDirectoryURL = URL(fileURLWithPath: settings.dataDirectory)
            var env = ProcessInfo.processInfo.environment
            let home = FileManager.default.homeDirectoryForCurrentUser.path
            env["PATH"] = [resources.appendingPathComponent("node/bin").path, "/opt/homebrew/bin", "/usr/local/bin", home + "/.local/bin", "/Applications/Codex.app/Contents/Resources", "/usr/bin", "/bin", "/usr/sbin", "/sbin", env["PATH"] ?? ""].joined(separator: ":")
            let receipt = Pipe()
            if isolated {
                process.environment = ["HOME": home, "PATH": resources.appendingPathComponent("node/bin").path + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", "TMPDIR": NSTemporaryDirectory()]
                process.standardOutput = receipt
            } else {
                process.environment = env; process.standardOutput = logHandle
            }
            process.standardError = logHandle
            process.terminationHandler = { process in
                DispatchQueue.main.async { self.serviceExited(process, resources: resources) }
            }
            try process.run(); child = process
            if !isolated { pollStartup(40); return }
            // Only contact a child which confirmed binding through our private pipe.
            let file = workRoot.appendingPathComponent("access-token")
            DispatchQueue.global().async {
                let ready = receipt.fileHandleForReading.availableData
                let token = try? String(contentsOf: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
                DispatchQueue.main.async {
                    guard process.isRunning, !self.quitting else { return }
                    guard ready == Data("Peyton desktop service ready.\n".utf8), let token, token.count == 43 else {
                        self.failure("The private Work service could not be verified."); return
                    }
                    self.credential = token
                    self.pollStartup(40)
                }
            }
        } catch { failure(error.localizedDescription) }
    }
    func pollStartup(_ remaining: Int) {
        guard child?.isRunning == true else { return }
        fetchStatus { status in
            if let status = status { self.connect(status) }
            else if remaining > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.pollStartup(remaining - 1) } }
            else { self.failure("The local service did not become ready. See File → Show Service Log. Your history remains in the workspace folder.") }
        }
    }
    func observe(_ status: ServiceStatus) {
        NSApplication.shared.dockTile.badgeLabel = status.unreadCount == 0 ? nil : String(status.unreadCount)
        if !firstStatus, status.latestUpdateId != lastUpdate, let id = status.latestUpdateId, UserDefaults.standard.bool(forKey: "PeytonNativeNotifications") {
            let content = UNMutableNotificationContent(); content.title = "Peyton has an update"; content.body = "Open Peyton to review completed work or items needing your attention."
            UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
        }
        firstStatus = false; lastUpdate = status.latestUpdateId
    }
    @objc func enableNotifications() {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
            UserDefaults.standard.set(granted, forKey: "PeytonNativeNotifications")
            DispatchQueue.main.async { self.alert("Native notifications", granted ? "Peyton will show generic updates while it is running. Ticket details stay in the app." : "Notifications remain off. You can enable Peyton in System Settings → Notifications. Updates remain saved in Peyton.") }
        }
    }
    @objc func backUp() {
        guard ready else { return }
        fetchJSON("/api/state") { state in
            guard let token = state?["csrf"] as? String else { self.failure("Could not prepare a backup. Reopen Peyton and try again."); return }
            var request = URLRequest(url: self.baseURL.appendingPathComponent("api/backups")); request.httpMethod = "POST"; request.timeoutInterval = 60
            request.setValue(token, forHTTPHeaderField: "X-Peyton-Token"); request.setValue("application/json", forHTTPHeaderField: "Content-Type"); request.httpBody = Data("{}".utf8)
            self.session.dataTask(with: request) { data, response, _ in DispatchQueue.main.async {
                let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
                if (response as? HTTPURLResponse)?.statusCode == 200 { self.alert("Backup saved", "A full history backup was saved in the workspace backups folder. Existing iCloud backup settings still apply.") }
                else { self.alert("Backup could not finish", json?["error"] as? String ?? "Check the service log and try again. Your workspace is unchanged.") }
            } }.resume()
        }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool { sender.orderOut(nil); return false }
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool { showWindow(nil); return true }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        if quitting || child?.isRunning != true { quitting = true; return .terminateNow }
        fetchStatus { status in
            if status == nil || status?.active == true || status?.maintenance == true {
                let alert = NSAlert(); alert.messageText = "Peyton is still working"; alert.informativeText = "Keep Peyton running to finish. Quitting stops the current work; its history and partial output remain saved."
                alert.addButton(withTitle: "Keep Running"); alert.addButton(withTitle: "Quit and Stop Work")
                if alert.runModal() != .alertSecondButtonReturn { sender.reply(toApplicationShouldTerminate: false); return }
            }
            self.quitting = true; self.statusTimer?.invalidate(); self.child?.terminate()
            self.waitForShutdown(sender, 70)
        }
        return .terminateLater
    }
    func waitForShutdown(_ sender: NSApplication, _ remaining: Int) {
        if child?.isRunning != true { sender.reply(toApplicationShouldTerminate: true) }
        else if remaining > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { self.waitForShutdown(sender, remaining - 1) } }
        else { alert("Service is still stopping", "Peyton is preserving current work. Wait a moment, then try Quit again."); quitting = false; sender.reply(toApplicationShouldTerminate: false) }
    }
    func applicationWillTerminate(_ notification: Notification) { statusTimer?.invalidate(); try? logHandle?.close() }
    func webView(_ view: WKWebView, didReceive challenge: URLAuthenticationChallenge, completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        let space = challenge.protectionSpace
        guard isolated else { completionHandler(.performDefaultHandling, nil); return }
        guard child?.isRunning == true, let credential, challenge.previousFailureCount == 0,
            space.host == "127.0.0.1", space.port == settings.port, space.protocol == "http",
            !space.isProxy(), space.authenticationMethod == NSURLAuthenticationMethodHTTPBasic
        else { completionHandler(.cancelAuthenticationChallenge, nil); return }
        completionHandler(.useCredential, URLCredential(user: "work", password: credential, persistence: .forSession))
    }
    func local(_ url: URL) -> Bool { url.scheme == "http" && url.host == "127.0.0.1" && url.port == (settings.port ?? 4310) }
    func webView(_ view: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { decisionHandler(.cancel); return }
        if local(url) { decisionHandler(action.shouldPerformDownload ? .download : .allow) }
        else { decisionHandler(.cancel); if action.navigationType == .linkActivated && ["https", "http", "mailto"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) } }
    }
    func webView(_ view: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition") ?? ""
        decisionHandler(disposition.lowercased().contains("attachment") || !response.canShowMIMEType ? .download : .allow)
    }
    func webView(_ view: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ view: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let panel = NSSavePanel(); panel.nameFieldStringValue = URL(fileURLWithPath: suggestedFilename).lastPathComponent; panel.canCreateDirectories = true
        panel.beginSheetModal(for: window) { result in
            guard result == .OK, let url = panel.url else { completionHandler(nil); return }
            if FileManager.default.fileExists(atPath: url.path) { self.alert("Choose a new filename", "Peyton keeps existing files intact. Save the download with a different name."); completionHandler(nil); return }
            completionHandler(url)
        }
    }
    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) { alert("Download failed", error.localizedDescription) }
    func webView(_ view: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url { if local(url) { view.load(action.request) } else if ["http", "https"].contains(url.scheme ?? "") { NSWorkspace.shared.open(url) } }; return nil
    }
    func webView(_ view: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel(); panel.canChooseFiles = true; panel.canChooseDirectories = false; panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.beginSheetModal(for: window) { completionHandler($0 == .OK ? panel.urls : nil) }
    }
    func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
        if smoke { checkSmoke(40) }
    }
    func checkSmoke(_ remaining: Int) {
        webView.evaluateJavaScript("if(document.querySelector('#page-title')?.textContent === 'Home' && document.querySelector('.delivery-home progress')) document.querySelector('#views [data-id=board]')?.click(); (document.querySelector('#page-title')?.textContent || '') + (document.body.innerText.includes('Preserved native smoke ticket') ? ' fixture-record-visible' : '')") { value, error in
            if let title = value as? String, title.contains("board"), title.contains("fixture-record-visible") {
                if CommandLine.arguments.contains("--smoke-recovery") {
                    if !self.smokeRestart, let process = self.child, process.isRunning {
                        self.smokeRestart = true
                        process.terminate()
                        return
                    }
                    guard self.crashes.count == 1, self.child?.isRunning == true, self.ready else {
                        self.finishSmoke(false, "The fixture service did not restart exactly once.")
                        return
                    }
                }
                self.finishSmoke(true, "Native WebKit loaded the bundled UI and rendered the isolated workspace.")
            }
            else if remaining > 0 { DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { self.checkSmoke(remaining - 1) } }
            else { self.finishSmoke(false, "Native interface did not render: \(error?.localizedDescription ?? "missing board")") }
        }
    }
    func finishSmoke(_ success: Bool, _ message: String) {
        guard !quitting else { return }; quitting = true
        smokeDeadline?.invalidate(); statusTimer?.invalidate()
        if success {
            webView.takeSnapshot(with: nil) { image, _ in
                if let data = image?.tiffRepresentation, let bitmap = NSBitmapImageRep(data: data), let png = bitmap.representation(using: .png, properties: [:]) { try? png.write(to: self.supportURL.appendingPathComponent("smoke.png")) }
                self.completeSmoke(success, message)
            }
        } else { completeSmoke(success, message) }
    }
    func completeSmoke(_ success: Bool, _ message: String) {
        child?.terminate()
        print("PEYTON_DESKTOP_SMOKE \(success ? "PASS" : "FAIL"): \(message)")
        DispatchQueue.global().async { self.child?.waitUntilExit(); exit(success ? 0 : 1) }
    }
    func webView(_ view: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failure("Could not load the local interface: \(error.localizedDescription)") }
    func webViewWebContentProcessDidTerminate(_ view: WKWebView) { if ready { view.reload() } }
    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) { showWindow(nil); completionHandler() }
}
