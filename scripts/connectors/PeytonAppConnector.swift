// Peyton app-check protocol v1. Embed unchanged in a supported project's app.
// Only inherited file descriptors 3 (requests) and 4 (redacted responses) are used.
import Foundation
import CryptoKit
import Darwin
import AppKit

// Save As uses the same destination resolver for UI and connector actions.
// A destination already chosen by the owner does not reopen the OS chooser.
// Interactive Save As still presents the ordinary NSSavePanel.
@MainActor enum PeytonAttachmentSaveAction {
    static func choose(name: String, window: NSWindow, destination: URL? = nil,
                       completion: @escaping (URL?) -> Void) {
        if let destination {
            guard destination.lastPathComponent == name,
                  !FileManager.default.fileExists(atPath: destination.path) else { completion(nil); return }
            completion(destination)
            return
        }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.beginSheetModal(for: window) { response in
            guard response == .OK, let url = panel.url else { completion(nil); return }
            completion(url)
        }
    }

    nonisolated static func write(_ data: Data, to url: URL) throws {
        try PeytonAttachmentFile.save(data, to: url)
    }

    nonisolated static func write(_ data: Data, directory: Int32, name: String) throws {
        try PeytonAttachmentFile.saveExclusive(data, directory: directory, name: name)
    }
}

struct PeytonConnectorRequest: Decodable, Sendable {
    let type: String
    let `protocol`: String
    let id: String
    let operation: String
    let selector: String
    let root: String
    let directory: String
    let name: String
    let maxBytes: Int
    var usesSaveAs: Bool { directory == root }

    static func decode(_ data: Data) throws -> Self {
        guard let object = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              Set(object.keys) == Set(["type", "protocol", "id", "operation", "selector", "root", "directory", "name", "maxBytes"]) else {
            throw PeytonConnectorFailure.failed
        }
        let value = try JSONDecoder().decode(Self.self, from: data)
        guard let physical = Darwin.realpath(value.root, nil) else { throw PeytonConnectorFailure.failed }
        defer { free(physical) }
        guard value.type == "execute", value.protocol == "peyton-app-check-v1",
              let uuid = UUID(uuidString: value.id), uuid.uuidString.lowercased() == value.id,
              value.operation == "mail.attachment-save", value.selector == "read-peyton-test",
              value.maxBytes == 25_000_000, value.root.hasPrefix("/"),
              String(cString: physical) == value.root,
              [value.root, value.root + "/build/peyton-checks"].contains(value.directory),
              value.name == "attachment-" + value.id + ".bin" else { throw PeytonConnectorFailure.failed }
        return value
    }
}

enum PeytonConnectorFailure: String, Error, Sendable {
    case failed
    case noTestMessage = "no-test-message"
    case noAttachment = "no-attachment"
    case notRead = "not-read"
    case tooLarge = "too-large"
    case needsSignIn = "needs-sign-in"
    case cancelled
}

struct PeytonConnectorAttachment: Sendable {
    let data: Data
    let readPreserved: Bool
    let labelsPreserved: Bool
    let starsPreserved: Bool
}

enum PeytonAttachmentFile {
    static func bounded(_ data: Data) throws {
        guard data.count <= 25_000_000 else { throw PeytonConnectorFailure.tooLarge }
    }

    // The ordinary Save As path calls this too; no attachment data leaves the app.
    static func save(_ data: Data, to url: URL) throws {
        try bounded(data)
        try data.write(to: url, options: .atomic)
    }

    static func openOutputDirectory(_ request: PeytonConnectorRequest) throws -> Int32 {
        let root = Darwin.open(request.root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard root >= 0 else { throw PeytonConnectorFailure.failed }
        defer { Darwin.close(root) }
        if request.usesSaveAs {
            let copy = dup(root)
            guard copy >= 0 else { throw PeytonConnectorFailure.failed }
            return copy
        }
        let build = openat(root, "build", O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard build >= 0 else { throw PeytonConnectorFailure.failed }
        defer { Darwin.close(build) }
        let output = openat(build, "peyton-checks", O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard output >= 0 else { throw PeytonConnectorFailure.failed }
        return output
    }

    static func saveExclusive(_ data: Data, directory: Int32, name: String) throws {
        try bounded(data)
        let file = openat(directory, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
        guard file >= 0 else { throw PeytonConnectorFailure.failed }
        defer { Darwin.close(file) }
        try data.withUnsafeBytes { bytes in
            var offset = 0
            while offset < bytes.count {
                let count = Darwin.write(file, bytes.baseAddress!.advanced(by: offset), bytes.count - offset)
                if count < 0 && errno == EINTR { continue }
                guard count > 0 else { throw PeytonConnectorFailure.failed }
                offset += count
            }
        }
        guard fsync(file) == 0 else { throw PeytonConnectorFailure.failed }
    }
}

private final class PeytonConnectorOnce: @unchecked Sendable {
    private let lock = NSLock()
    private var used = false
    func take() -> Bool {
        lock.lock(); defer { lock.unlock() }
        guard !used else { return false }
        used = true
        return true
    }
}

final class PeytonAppConnector: @unchecked Sendable {
    static var requested: Bool { CommandLine.arguments.contains("--peyton-connector") }
    private let state: @MainActor () -> String
    private let execute: @MainActor (PeytonConnectorRequest, @escaping @Sendable (Result<PeytonConnectorAttachment, PeytonConnectorFailure>) -> Void) -> Void
    private let disconnected: @MainActor () -> Void
    private let saveAs: (@MainActor (PeytonConnectorRequest, @escaping @Sendable (Bool) -> Void) -> Void)?
    private let mode: String
    private let version: String
    private let build: String
    private let output = FileHandle(fileDescriptor: 4, closeOnDealloc: false)
    private let lock = NSLock()
    private var previousState = ""
    private var timer: Timer?
    private var used = false

    init(mode: String, version: String, build: String,
         state: @escaping @MainActor () -> String,
         execute: @escaping @MainActor (PeytonConnectorRequest, @escaping @Sendable (Result<PeytonConnectorAttachment, PeytonConnectorFailure>) -> Void) -> Void,
         disconnected: @escaping @MainActor () -> Void,
         saveAs: (@MainActor (PeytonConnectorRequest, @escaping @Sendable (Bool) -> Void) -> Void)? = nil) {
        self.mode = mode; self.version = version; self.build = build
        self.state = state; self.execute = execute; self.disconnected = disconnected
        self.saveAs = saveAs
    }

    @MainActor
    func start() {
        guard fcntl(3, F_GETFD) >= 0, fcntl(4, F_GETFD) >= 0 else { disconnected(); return }
        guard fcntl(3, F_SETFL, fcntl(3, F_GETFL) & ~O_NONBLOCK) == 0,
              fcntl(4, F_SETFL, fcntl(4, F_GETFL) & ~O_NONBLOCK) == 0 else { disconnected(); return }
        send(["type":"hello", "protocol":"peyton-app-check-v1", "bundleId":"local.peyton.mail",
              "version":version, "build":build, "mode":mode])
        publishState()
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.publishState() }
        }
        DispatchQueue.global(qos: .utility).async { [weak self] in self?.readRequests() }
    }

    @MainActor
    private func publishState() {
        let value = state()
        guard ["ready","needs-sign-in","busy","unavailable"].contains(value), value != previousState else { return }
        previousState = value
        send(["type":"state", "state":value])
    }

    private func send(_ value: [String: Any]) {
        lock.lock(); defer { lock.unlock() }
        guard let encoded = try? JSONSerialization.data(withJSONObject: value), encoded.count < 4096 else { return }
        do { try output.write(contentsOf: encoded + Data([10])) } catch { /* Parent closed the private channel. */ }
    }

    private func readRequests() {
        var buffer = Data()
        var bytes = [UInt8](repeating: 0, count: 4096)
        while true {
                let count = Darwin.read(3, &bytes, bytes.count)
                if count < 0 && errno == EINTR { continue }
                if count <= 0 { break }
                buffer.append(contentsOf: bytes[..<count])
                guard buffer.count <= 8192 else { break }
                while let newline = buffer.firstIndex(of: 10) {
                    let line = Data(buffer[..<newline]); buffer.removeSubrange(...newline)
                    guard let request = try? PeytonConnectorRequest.decode(line) else {
                        send(["type":"state", "state":"unavailable"])
                        Task { @MainActor in self.timer?.invalidate(); self.disconnected() }
                        return
                    }
                    Task { @MainActor in self.perform(request) }
                }
        }
        Task { @MainActor in self.timer?.invalidate(); self.disconnected() }
    }

    @MainActor
    private func perform(_ request: PeytonConnectorRequest) {
        guard !used, state() == "ready", !request.usesSaveAs || saveAs != nil,
              let directory = try? PeytonAttachmentFile.openOutputDirectory(request) else {
            finish(request.id, .failure(.failed)); return
        }
        used = true
        let resultOnce = PeytonConnectorOnce()
        execute(request) { result in
          guard resultOnce.take() else { return }
          Task { @MainActor in
            do {
                let attachment = try result.get()
                guard attachment.readPreserved, attachment.labelsPreserved, attachment.starsPreserved else {
                    throw PeytonConnectorFailure.failed
                }
                if request.usesSaveAs, let saveAs = self.saveAs {
                    let saveOnce = PeytonConnectorOnce()
                    saveAs(request) { accepted in
                        guard saveOnce.take() else { return }
                        self.save(request, attachment, directory: directory, accepted: accepted)
                    }
                } else {
                    self.save(request, attachment, directory: directory, accepted: true)
                }
            } catch {
                Darwin.close(directory)
                self.finish(request.id, .failure(error as? PeytonConnectorFailure ?? .failed))
            }
          }
        }
    }

    private func save(_ request: PeytonConnectorRequest, _ attachment: PeytonConnectorAttachment,
                      directory: Int32, accepted: Bool) {
        defer { Darwin.close(directory) }
        do {
            guard accepted else { throw PeytonConnectorFailure.cancelled }
            if request.usesSaveAs {
                try PeytonAttachmentSaveAction.write(attachment.data, directory: directory, name: request.name)
            } else {
                try PeytonAttachmentFile.saveExclusive(attachment.data, directory: directory, name: request.name)
            }
            finish(request.id, .success(attachment), saveAsUsed: request.usesSaveAs)
        } catch { finish(request.id, .failure(error as? PeytonConnectorFailure ?? .failed)) }
    }

    private func finish(_ id: String, _ result: Result<PeytonConnectorAttachment, PeytonConnectorFailure>, saveAsUsed: Bool = false) {
        switch result {
        case .success(let value):
            var receipt: [String: Any] = ["type":"result", "id":id, "code":"passed", "bytes":value.data.count,
                  "sha256":SHA256.hash(data: value.data).map { String(format:"%02x", $0) }.joined(),
                  "readPreserved":value.readPreserved,"labelsPreserved":value.labelsPreserved,"starsPreserved":value.starsPreserved]
            if saveAsUsed { receipt["saveAsUsed"] = true }
            send(receipt)
        case .failure(let failure):
            send(["type":"result", "id":id,"code":failure.rawValue,"bytes":0,"sha256":"",
                  "readPreserved":false,"labelsPreserved":false,"starsPreserved":false])
        }
    }
}
