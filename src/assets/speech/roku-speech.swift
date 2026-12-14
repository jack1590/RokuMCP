// The transcription part is adapted from transcribe.swift in https://github.com/markwpearce/roku-speech-capture, used under its license:
//
// MIT License
//
// Copyright (c) 2026 Mark Pearce
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.
//
// roku-mcp's speech helper (macOS 26+). Every mode prints JSON on stdout and errors on stderr.
//   roku-speech list                              audio inputs: {"inputs":[{"name","id"}]}
//   roku-speech record <id> <out.wav> <maxSeconds> records an input at its native format until SIGINT,
//       SIGTERM or maxSeconds: prints {"started":<seconds already buffered>} when audio arrives, then
//       peak-normalizes the file and prints {"peakDb":<peak before normalizing, or null>}. Exit 3: no
//       microphone permission.
//   roku-speech check [locale]                    checks the locale and installs its speech model
//   roku-speech transcribe <file> [locale]        {"words":[{"text","start","end"}],"warning"?}, times in s
// Recording uses AVCaptureSession, not ffmpeg: ffmpeg 7.1's avfoundation input dropped about 70% of a
// MacroSilicon capture card's 96 kHz samples, so the speech played fast and came back garbled.
import AVFoundation
import Foundation
import Speech

let usage = "usage: roku-speech list | record <id> <out.wav> <maxSeconds> | check [locale] | transcribe <file> [locale]"

@main
struct RokuSpeech {
  static func main() async {
    let args = Array(CommandLine.arguments.dropFirst())
    switch args.first {
    case "list":
      emit(["inputs": audioInputs().map { ["name": $0.localizedName, "id": $0.uniqueID] }])
    case "record":
      guard args.count == 4, let maxSeconds = Double(args[3]), maxSeconds > 0 else { fail(usage, code: 2) }
      await record(id: args[1], to: URL(fileURLWithPath: args[2]), maxSeconds: maxSeconds)
    case "check":
      await transcribe(file: nil, localeID: args.count > 1 ? args[1] : "en-US")
    case "transcribe":
      guard args.count >= 2 else { fail(usage, code: 2) }
      await transcribe(file: URL(fileURLWithPath: args[1]), localeID: args.count > 2 ? args[2] : "en-US")
    default:
      fail(usage, code: 2)
    }
  }

  static func audioInputs() -> [AVCaptureDevice] {
    AVCaptureDevice.DiscoverySession(deviceTypes: [.microphone, .external], mediaType: .audio, position: .unspecified).devices
  }

  // MARK: Recording

  static func record(id: String, to url: URL, maxSeconds: Double) async {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: break
    case .notDetermined:
      if !(await AVCaptureDevice.requestAccess(for: .audio)) { fail("microphone access was not granted", code: 3) }
    default:
      fail("microphone access is denied", code: 3)
    }
    guard let device = audioInputs().first(where: { $0.uniqueID == id }) else { fail("no audio input with id \(id)") }
    let session = AVCaptureSession()
    let output = AVCaptureAudioDataOutput()
    // Float32 at the device's own rate and channels (no rate or channel keys: no conversion).
    output.audioSettings = [AVFormatIDKey: kAudioFormatLinearPCM, AVLinearPCMBitDepthKey: 32, AVLinearPCMIsFloatKey: true, AVLinearPCMIsNonInterleaved: true]
    let recorder = Recorder(url: url)
    let queue = DispatchQueue(label: "roku-speech.capture")
    output.setSampleBufferDelegate(recorder, queue: queue)
    do {
      let input = try AVCaptureDeviceInput(device: device)
      guard session.canAddInput(input), session.canAddOutput(output) else { fail("cannot record from \(device.localizedName)") }
      session.addInput(input)
      session.addOutput(output)
    } catch {
      fail("cannot open \(device.localizedName): \(error)")
    }
    for name in [AVCaptureSession.runtimeErrorNotification, AVCaptureSession.wasInterruptedNotification, AVCaptureDevice.wasDisconnectedNotification] {
      NotificationCenter.default.addObserver(forName: name, object: nil, queue: nil) { note in
        let error = note.userInfo?[AVCaptureSessionErrorKey].map { ": \($0)" } ?? ""
        fail("recording stopped (\(note.name.rawValue)\(error))")
      }
    }
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    var sources: [DispatchSourceSignal] = []
    session.startRunning()
    await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
      let once = Once(done)
      for sig in [SIGINT, SIGTERM] {
        let source = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        source.setEventHandler { once.fire() }
        source.resume()
        sources.append(source)
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + maxSeconds) { once.fire() }
    }
    session.stopRunning()
    let (peak, error) = queue.sync { recorder.close() }
    if let error { fail("could not write \(url.path): \(error)") }
    guard peak > 0 else {
      emit(["peakDb": NSNull()])
      return
    }
    let peakDb = 20 * log10(Double(peak))
    // Peak-normalize to -1 dBFS, but never amplify silence or noise (below -60 dBFS) or by more than 30 dB.
    if peakDb > -60 && peakDb < -1.5 {
      do {
        try normalize(url, gain: Float(min(pow(10, (-1 - peakDb) / 20), 31.6)))
      } catch {
        fail("could not normalize \(url.path): \(error)")
      }
    }
    emit(["peakDb": (peakDb * 10).rounded() / 10])
  }

  static func normalize(_ url: URL, gain: Float) throws {
    let source = try AVAudioFile(forReading: url)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: source.processingFormat, frameCapacity: AVAudioFrameCount(source.length)) else { return }
    try source.read(into: buffer)
    if let channels = buffer.floatChannelData {
      for c in 0..<Int(buffer.format.channelCount) {
        for i in 0..<Int(buffer.frameLength) { channels[c][i] *= gain }
      }
    }
    let tmp = url.deletingLastPathComponent().appendingPathComponent("normalized-" + url.lastPathComponent)
    do {
      let out = try AVAudioFile(forWriting: tmp, settings: source.fileFormat.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
      try out.write(from: buffer)
    }
    _ = try FileManager.default.replaceItemAt(url, withItemAt: tmp)
  }

  // MARK: Transcription

  static func transcribe(file: URL?, localeID: String) async {
    do {
      let requested = Locale(identifier: localeID)
      guard SpeechTranscriber.isAvailable else { fail("on-device transcription is not available on this Mac") }
      guard let locale = await SpeechTranscriber.supportedLocale(equivalentTo: requested) else {
        let supported = await SpeechTranscriber.supportedLocales.map { $0.identifier(.bcp47) }.sorted()
        fail("locale \(requested.identifier(.bcp47)) is not supported; supported: \(supported.joined(separator: ", "))")
      }
      let transcriber = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange])
      var warning: String?
      do {
        // false also means "already reserved": warn only when the locale is not among the reserved ones.
        let reservedNow = try await AssetInventory.reserve(locale: locale)
        let reserved = await AssetInventory.reservedLocales
        if !reservedNow && !reserved.contains(where: { $0.identifier(.bcp47) == locale.identifier(.bcp47) }) {
          warning = "could not reserve the \(locale.identifier) speech locale (reserved: \(reserved.map { $0.identifier(.bcp47) }))"
        }
      } catch {
        warning = "could not reserve the \(locale.identifier) speech locale: \(error)"
      }
      if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        try await request.downloadAndInstall()
      }
      guard let file else {
        emit(["ok": true])
        return
      }
      let analyzer = SpeechAnalyzer(modules: [transcriber])
      let audio = try AVAudioFile(forReading: file)
      let collector = Task { () -> [[String: Any]] in
        var words: [[String: Any]] = []
        for try await result in transcriber.results {
          for run in result.text.runs {
            let text = String(result.text[run.range].characters)
            guard !text.trimmingCharacters(in: .whitespaces).isEmpty else { continue }
            let range = run.audioTimeRange ?? result.range
            words.append(["text": text, "start": range.start.seconds, "end": range.end.seconds])
          }
        }
        return words
      }
      if let last = try await analyzer.analyzeSequence(from: audio) {
        try await analyzer.finalizeAndFinish(through: last)
      } else {
        await analyzer.cancelAndFinishNow()
      }
      var json: [String: Any] = ["words": try await collector.value]
      if let warning { json["warning"] = warning }
      emit(json)
    } catch {
      fail("\(error)")
    }
  }
}

/** Resumes a continuation once; only touched on the main queue. */
final class Once: @unchecked Sendable {
  private var continuation: CheckedContinuation<Void, Never>?
  init(_ continuation: CheckedContinuation<Void, Never>) { self.continuation = continuation }
  func fire() {
    continuation?.resume()
    continuation = nil
  }
}

/** Writes the capture to a 16-bit WAV at the device's format and tracks the peak sample. */
final class Recorder: NSObject, AVCaptureAudioDataOutputSampleBufferDelegate {
  let url: URL
  var file: AVAudioFile?
  var peak: Float = 0
  var error: Error?
  var started = false

  init(url: URL) { self.url = url }

  func captureOutput(_ output: AVCaptureOutput, didOutput sample: CMSampleBuffer, from connection: AVCaptureConnection) {
    guard error == nil, let description = CMSampleBufferGetFormatDescription(sample) else { return }
    let format = AVAudioFormat(cmAudioFormatDescription: description)
    let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sample))
    guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return }
    buffer.frameLength = frames
    guard CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames), into: buffer.mutableAudioBufferList) == noErr else { return }
    do {
      if file == nil {
        let settings: [String: Any] = [AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: format.sampleRate, AVNumberOfChannelsKey: format.channelCount, AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false]
        file = try AVAudioFile(forWriting: url, settings: settings, commonFormat: format.commonFormat, interleaved: format.isInterleaved)
      }
      try file!.write(from: buffer)
    } catch {
      self.error = error
      return
    }
    if let channels = buffer.floatChannelData {
      for c in 0..<Int(format.channelCount) {
        for i in 0..<Int(frames) { peak = max(peak, abs(channels[c][i])) }
      }
    }
    if !started {
      started = true
      emit(["started": Double(frames) / format.sampleRate])
    }
  }

  /** Closes the file (finishing its header) and returns the peak. */
  func close() -> (Float, Error?) {
    file = nil
    return (peak, error)
  }
}

func emit(_ value: Any) {
  let data = try! JSONSerialization.data(withJSONObject: value)
  FileHandle.standardOutput.write(data + Data("\n".utf8))
}

func fail(_ message: String, code: Int32 = 1) -> Never {
  FileHandle.standardError.write(Data((message + "\n").utf8))
  exit(code)
}
