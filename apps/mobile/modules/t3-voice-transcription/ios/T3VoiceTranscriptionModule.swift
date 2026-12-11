import AVFoundation
import AudioToolbox
import ExpoModulesCore
import Foundation

public class T3VoiceTranscriptionModule: Module {
  private let liveCapture = LivePcmCapture()

  public func definition() -> ModuleDefinition {
    Name("T3VoiceTranscription")

    Events("onPcmChunk")

    Function("isAppleSpeechAvailable") {
      if #available(iOS 26, *) { return AppleSpeechEngine.isAvailable }
      return false
    }

    AsyncFunction("prepareAppleSpeech") { (locale: String) async throws -> String? in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      do {
        return try await AppleSpeechEngine.prepare(locale)
      } catch AppleSpeechEngine.Failure.unsupportedLocale {
        return nil
      }
    }

    AsyncFunction("transcribeWithAppleSpeech") { (uri: URL, locale: String) async throws -> String in
      guard #available(iOS 26, *) else { throw CocoaError(.featureUnsupported) }
      return try await AppleSpeechEngine.transcribe(locale, file: uri)
    }

    AsyncFunction("startPcmStream") { () throws in
      try self.liveCapture.start { [weak self] chunk in
        self?.sendEvent("onPcmChunk", ["pcm": chunk])
      }
    }

    AsyncFunction("stopPcmStream") { () in
      self.liveCapture.stop(flush: true)
    }

    Function("cancelPcmStream") {
      self.liveCapture.stop(flush: false)
    }

    Function("getPcmStreamStatus") { () -> [String: Any] in
      return self.liveCapture.status()
    }

    AsyncFunction("decodeRecording") { (uri: URL) throws -> Data in
      guard uri.isFileURL else { throw CocoaError(.fileReadUnsupportedScheme) }
      var opened: ExtAudioFileRef?
      try check(ExtAudioFileOpenURL(uri as CFURL, &opened))
      guard let file = opened else { throw CocoaError(.fileReadCorruptFile) }
      defer { ExtAudioFileDispose(file) }
      var format = AudioStreamBasicDescription(
        mSampleRate: 16_000, mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 2, mFramesPerPacket: 1, mBytesPerFrame: 2,
        mChannelsPerFrame: 1, mBitsPerChannel: 16, mReserved: 0)
      let formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
      try check(ExtAudioFileSetProperty(file, kExtAudioFileProperty_ClientDataFormat, formatSize, &format))
      var pcm = Data()
      var chunk = [Int16](repeating: 0, count: 8192)
      try chunk.withUnsafeMutableBytes { bytes in
        while true {
          var frames = UInt32(bytes.count / 2)
          var buffers = AudioBufferList(mNumberBuffers: 1, mBuffers: AudioBuffer(
            mNumberChannels: 1, mDataByteSize: UInt32(bytes.count), mData: bytes.baseAddress))
          try check(ExtAudioFileRead(file, &frames, &buffers))
          if frames == 0 { break }
          let count = Int(frames) * 2
          pcm.append(contentsOf: bytes.prefix(count))
        }
      }
      guard !pcm.isEmpty else { throw CocoaError(.fileReadCorruptFile) }
      return pcm
    }
  }
}

private final class LivePcmCapture {
  private let lock = NSLock()
  private var engine: AVAudioEngine?
  private var converter: AVAudioConverter?
  private var converterSourceFormat: AVAudioFormat?
  private var onChunk: ((Data) -> Void)?
  private var pending = Data()
  private var startedAt: Date?
  private var isRecording = false
  private var meteringDb: Double = -160.0
  // 200 ms of 16 kHz mono Int16 PCM = 3,200 samples = 6,400 bytes per WS frame.
  private let flushThresholdBytes = 6_400

  func start(onChunk: @escaping (Data) -> Void) throws {
    stop(flush: false)
    guard
      let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatInt16,
        sampleRate: 16_000,
        channels: 1,
        interleaved: true,
      )
    else {
      throw NSError(
        domain: "T3VoiceTranscription",
        code: -2,
        userInfo: [NSLocalizedDescriptionKey: "Could not create 16 kHz PCM target format."],
      )
    }

    var lastError: Error?
    for attempt in 0..<2 {
      do {
        try AVAudioSession.sharedInstance().setActive(true)
        let engine = AVAudioEngine()
        let inputNode = engine.inputNode

        lock.lock()
        self.engine = engine
        self.converter = nil
        self.converterSourceFormat = nil
        self.onChunk = onChunk
        self.pending = Data()
        self.startedAt = Date()
        self.isRecording = true
        self.meteringDb = -160.0
        lock.unlock()

        // Passing format: nil lets CoreAudio track the live hardware format across route switches.
        inputNode.installTap(onBus: 0, bufferSize: 2_048, format: nil) { [weak self] buffer, _ in
          self?.handleBuffer(buffer, targetFormat: targetFormat)
        }
        engine.prepare()
        try engine.start()
        return
      } catch {
        lastError = error
        stop(flush: false)
        if attempt == 0 {
          Thread.sleep(forTimeInterval: 0.1)
        }
      }
    }
    throw lastError ?? NSError(
      domain: "T3VoiceTranscription",
      code: -1,
      userInfo: [NSLocalizedDescriptionKey: "Could not start live audio capture."],
    )
  }

  func stop(flush: Bool) {
    lock.lock()
    let currentEngine = self.engine
    let callback = self.onChunk
    let remainder = flush ? self.pending : Data()
    self.engine = nil
    self.converter = nil
    self.converterSourceFormat = nil
    self.onChunk = nil
    self.pending = Data()
    self.isRecording = false
    self.startedAt = nil
    self.meteringDb = -160.0
    lock.unlock()

    currentEngine?.inputNode.removeTap(onBus: 0)
    currentEngine?.stop()

    if flush, !remainder.isEmpty {
      callback?(remainder)
    }
  }

  func status() -> [String: Any] {
    lock.lock()
    let recording = isRecording
    let durationMs = startedAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? 0
    let db = meteringDb
    lock.unlock()
    return [
      "isRecording": recording,
      "durationMillis": durationMs,
      "metering": db,
    ]
  }

  private func resolveConverter(
    from sourceFormat: AVAudioFormat,
    to targetFormat: AVAudioFormat,
  ) -> AVAudioConverter? {
    lock.lock()
    defer { lock.unlock() }
    if let existing = converter, converterSourceFormat == sourceFormat {
      return existing
    }
    guard let created = AVAudioConverter(from: sourceFormat, to: targetFormat) else {
      return nil
    }
    converter = created
    converterSourceFormat = sourceFormat
    return created
  }

  private func handleBuffer(
    _ buffer: AVAudioPCMBuffer,
    targetFormat: AVAudioFormat,
  ) {
    guard buffer.frameLength > 0, buffer.format.sampleRate > 0,
      let converter = resolveConverter(from: buffer.format, to: targetFormat)
    else { return }

    let ratio = targetFormat.sampleRate / buffer.format.sampleRate
    let capacity = AVAudioFrameCount(ceil(Double(buffer.frameLength) * ratio)) + 16
    guard let converted = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: capacity) else {
      return
    }
    var supplied = false
    var error: NSError?
    let status = converter.convert(to: converted, error: &error) { _, outStatus in
      if supplied {
        outStatus.pointee = .noDataNow
        return nil
      }
      supplied = true
      outStatus.pointee = .haveData
      return buffer
    }
    guard status != .error, error == nil, converted.frameLength > 0,
      let channelData = converted.int16ChannelData
    else { return }

    let sampleCount = Int(converted.frameLength)
    let ptr = channelData.pointee
    var sumSquares: Double = 0
    for index in 0..<sampleCount {
      let normalized = Double(ptr[index]) / 32768.0
      sumSquares += normalized * normalized
    }
    let rms = sqrt(sumSquares / Double(max(1, sampleCount)))
    let db = rms > 1e-8 ? max(-160.0, 20.0 * log10(rms)) : -160.0
    let chunk = Data(bytes: ptr, count: sampleCount * MemoryLayout<Int16>.size)

    var toEmit: Data?
    var callback: ((Data) -> Void)?
    lock.lock()
    if isRecording {
      meteringDb = db
      pending.append(chunk)
      if pending.count >= flushThresholdBytes {
        toEmit = pending
        pending = Data()
        callback = onChunk
      }
    }
    lock.unlock()

    if let toEmit {
      callback?(toEmit)
    }
  }
}

private func check(_ status: OSStatus) throws {
  guard status == noErr else { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
}
