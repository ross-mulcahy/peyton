// Link into an offline macOS smoke target. Events stay in this process.
// The application supplies window coordinates and an observed state transition.
import AppKit

@MainActor
final class PeytonDesktopProbe: NSObject {
    enum Failure: Error { case unavailable, menuItem, observation, frame }
    private let window: NSWindow
    private let output: URL
    private let build: String
    private var steps: [[String: Any]] = []
    private var requestedItem: String?
    private weak var trackedMenu: NSMenu?
    private var invoked = false

    init(window: NSWindow, build: String, offline: Bool) throws {
        guard offline, CommandLine.arguments.contains("--smoke-test"),
              let path = ProcessInfo.processInfo.environment["PEYTON_TEST_OUTPUT_DIR"],
              !path.isEmpty, !build.isEmpty else { throw Failure.unavailable }
        self.window = window
        self.build = build
        output = URL(fileURLWithPath: path, isDirectory: true)
    }

    var report: [String: Any] {
        ["format": "peyton-desktop-v1", "offline": true, "build": build, "steps": steps]
    }

    @objc private func tracking(_ notification: Notification) {
        guard let menu = notification.object as? NSMenu, let title = requestedItem else { return }
        trackedMenu = menu
        // Tracking runs a nested run loop. Close even an unexpected menu.
        RunLoop.main.perform(inModes: [.eventTracking, .default]) { [weak self] in
            MainActor.assumeIsolated {
                guard let menu = self?.trackedMenu else { return }
                menu.cancelTracking()
                let index = menu.indexOfItem(withTitle: title)
                guard let self, self.requestedItem == title, index >= 0,
                      let item = menu.item(at: index), item.isEnabled, !item.isHidden else { return }
                self.invoked = true
                menu.performActionForItem(at: index)
            }
        }
    }

    enum Input {
        case click(NSPoint), doubleClick(NSPoint), menu(NSPoint, String), controlMenu(NSPoint, String), shortcut(String, UInt16)
    }

    func step(_ input: Input, target: String, observe: () -> String?) async throws {
        guard steps.count < 12, window.isVisible, window.isKeyWindow,
              let view = window.contentView, observe() == nil else { throw Failure.unavailable }
        let number = window.windowNumber
        let action: String
        let notifications = NotificationCenter.default
        defer {
            notifications.removeObserver(self, name: NSMenu.didBeginTrackingNotification, object: nil)
            requestedItem = nil
        }
        switch input {
        case let .shortcut(key, code):
            action = "shortcut"
            guard key.count == 1 else { throw Failure.unavailable }
            for type in [NSEvent.EventType.keyDown, .keyUp] {
                guard let event = NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: number, context: nil,
                    characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: code)
                    else { throw Failure.unavailable }
                NSApp.postEvent(event, atStart: false)
            }
        case let .click(point), let .doubleClick(point), let .menu(point, _), let .controlMenu(point, _):
            guard view.bounds.contains(view.convert(point, from: nil)) else { throw Failure.unavailable }
            var types: [NSEvent.EventType] = [.leftMouseDown, .leftMouseUp]
            switch input {
            case let .menu(_, title), let .controlMenu(_, title):
                if case .controlMenu = input { action = "control-menu" }
                else { action = "menu"; types = [.rightMouseDown, .rightMouseUp] }
                requestedItem = title
                invoked = false
                notifications.addObserver(self, selector: #selector(tracking(_:)),
                    name: NSMenu.didBeginTrackingNotification, object: nil)
            case .doubleClick: action = "double-click"
            default: action = "click"
            }
            for count in 1...(action == "double-click" ? 2 : 1) {
                if count == 2 { try await Task.sleep(nanoseconds: 80_000_000) }
                for type in types {
                    guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: action == "control-menu" ? [.control] : [],
                        timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: number, context: nil,
                        eventNumber: 2 * steps.count + count, clickCount: count, pressure: type == .leftMouseUp ? 0 : 1) else { throw Failure.unavailable }
                    NSApp.postEvent(event, atStart: false)
                    if type == .leftMouseDown { try await Task.sleep(nanoseconds: 45_000_000) }
                }
            }
        }
        for _ in 0..<100 {
            try await Task.sleep(nanoseconds: 50_000_000)
            guard let observed = observe() else { continue }
            if requestedItem != nil && !invoked { throw Failure.menuItem }
            let file = "desktop-\(steps.count + 1).png"
            let capture = action == "double-click" ? NSApp.keyWindow ?? window : window
            capture.displayIfNeeded()
            guard let view = capture.contentView else { throw Failure.frame }
            guard let image = view.bitmapImageRepForCachingDisplay(in: view.bounds) else { throw Failure.frame }
            view.cacheDisplay(in: view.bounds, to: image)
            guard let png = image.representation(using: .png, properties: [:]) else { throw Failure.frame }
            try png.write(to: output.appendingPathComponent(file), options: .withoutOverwriting)
            steps.append(["action": action, "target": target, "observed": observed,
                          "dispatched": true, "file": file])
            return
        }
        throw Failure.observation
    }
}
