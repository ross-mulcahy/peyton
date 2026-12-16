// macOS 15+. Record only windows owned by the launched process, including
// transient menus. Never fall back to display-wide capture or record audio.
import Foundation
import AppKit
import ScreenCaptureKit
import AVFoundation

@available(macOS 15.0, *)
final class Recording: NSObject, SCRecordingOutputDelegate, SCStreamDelegate {
    private let completion = DispatchSemaphore(value: 0)
    private var failure: Error?
    func recordingOutputDidFinishRecording(_ output: SCRecordingOutput) { completion.signal() }
    func recordingOutput(_ output: SCRecordingOutput, didFailWithError error: Error) {
        failure = error
        completion.signal()
    }
    func stream(_ stream: SCStream, didStopWithError error: Error) {
        failure = error
        completion.signal()
    }

    func capture(pid: pid_t, url: URL, seconds: Int) async throws {
        guard CGPreflightScreenCaptureAccess() else { throw Issue("Window recording permission unavailable.") }
        for _ in 0..<50 {
            if NSRunningApplication(processIdentifier: pid) != nil { break }
            try await Task.sleep(nanoseconds: 100_000_000)
        }
        guard let app = NSRunningApplication(processIdentifier:pid) else { throw Issue("Offline app did not launch.") }
        var filter: SCContentFilter?
        for _ in 0..<60 {
            if app.isTerminated { throw Issue("Offline app exited before recording.") }
            let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
            if let window = content.windows.first(where: { $0.owningApplication?.processID == pid &&
                $0.windowLayer == 0 && $0.frame.width > 100 && $0.frame.height > 100 }),
                let owner = window.owningApplication,
                let display = content.displays.first(where: { $0.frame.contains(CGPoint(x:window.frame.midX,y:window.frame.midY)) }) {
                filter = SCContentFilter(display: display, including: [owner], exceptingWindows: [])
                break
            }
            try await Task.sleep(nanoseconds: 200_000_000)
        }
        guard let filter else { throw Issue("No visible app window on the current desktop.") }
        let config = SCStreamConfiguration()
        let scale = min(1.0, 1920 / filter.contentRect.width, 1200 / filter.contentRect.height)
        config.width = Int(filter.contentRect.width * scale / 2) * 2
        config.height = Int(filter.contentRect.height * scale / 2) * 2
        config.minimumFrameInterval = CMTime(value: 1, timescale: 12)
        config.capturesAudio = false
        config.captureMicrophone = false
        config.showsCursor = false
        let stream = SCStream(filter:filter, configuration:config, delegate:self)
        let options = SCRecordingOutputConfiguration()
        options.outputURL = url
        options.outputFileType = .mp4
        options.videoCodecType = .h264
        let output = SCRecordingOutput(configuration:options, delegate:self)
        try stream.addRecordingOutput(output)
        try await stream.startCapture()
        print("Recording test app only")
        fflush(stdout)
        for _ in 0..<(seconds * 4) {
            try await Task.sleep(nanoseconds:250_000_000)
            if app.isTerminated || FileManager.default.fileExists(atPath:url.path + ".stop") { break }
            if output.recordedFileSize > 48*1024*1024 { break }
        }
        try await stream.stopCapture()
        let completed = await withCheckedContinuation { continuation in
            DispatchQueue.global().async { [completion] in
                continuation.resume(returning: completion.wait(timeout: .now()+8) == .success)
            }
        }
        guard completed else { throw Issue("Capture did not finish.") }
        if let failure { throw failure }
        let movie = AVURLAsset(url:url)
        let duration = try await movie.load(.duration).seconds
        let audio = try await movie.loadTracks(withMediaType:.audio)
        let video = try await movie.loadTracks(withMediaType:.video)
        guard audio.isEmpty, video.count == 1, duration.isFinite, duration >= 1, duration <= Double(seconds)+3
            else { throw Issue("Invalid silent video track.") }
        print("duration=\(duration)")
    }
}

struct Issue: Error, CustomStringConvertible {
    let description: String
    init(_ text:String) { description = text }
}
@main struct Recorder {
    static func main() async {
        do {
            let args = CommandLine.arguments
            guard #available(macOS 15.0,*), args.count == 4, let pid = Int32(args[1]),pid>1,
                let seconds = Int(args[3]),(5...120).contains(seconds) else { throw Issue("Requires macOS 15 and a bounded test process.") }
            try await Recording().capture(pid:pid,url:URL(fileURLWithPath:args[2]),seconds:seconds)
        } catch { FileHandle.standardError.write(Data("\(error)\n".utf8));exit(1) }
    }
}
