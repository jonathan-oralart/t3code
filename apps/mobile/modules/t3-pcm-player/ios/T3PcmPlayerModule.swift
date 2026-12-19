import AVFoundation
import ExpoModulesCore
import Foundation

/// Audio held before playback starts or resumes after the network falls behind.
private let jitterSeconds = 0.05
/// Smallest buffer scheduled once playing, so a trickle of bytes is not thousands of buffers.
private let chunkSeconds = 0.02

private struct PcmPlayerFailure: Error {
  let message: String
  /// Nothing was played yet, so the caller can still play the MP3 instead.
  let beforeAudio: Bool
}

/// Plays one raw mono s16le PCM stream as it downloads. All state lives on the module's queue.
private final class PcmStreamPlayer {
  let id: Int
  private unowned let module: T3PcmPlayerModule
  private let engine = AVAudioEngine()
  private let node = AVAudioPlayerNode()
  /// Time-domain, as AVPlayer plays speech: AVAudioUnitTimePitch is spectral and smears consonants.
  private let timeStretch = AVAudioUnitTimeEffect(
    audioComponentDescription: AudioComponentDescription(
      componentType: kAudioUnitType_FormatConverter,
      componentSubType: kAudioUnitSubType_AUiPodTimeOther,
      componentManufacturer: kAudioUnitManufacturer_Apple,
      componentFlags: 0,
      componentFlagsMask: 0
    ))
  private var format: AVAudioFormat?

  private(set) var task: URLSessionDataTask?
  private var url: URL?
  /// Bumped per stream, so buffers and callbacks of a replaced stream are ignored.
  private var generation = 0
  private var carry: UInt8?
  private var pending = Data()
  private var receivedAny = false
  private var streamEnded = false
  private var finished = false

  private var sampleRate = 24_000.0
  /// Where the stream's first sample plays on the speech's clock.
  private var startSeconds = 0.0
  private var scheduledFrames: Int64 = 0
  private var playedFrames: Int64 = 0
  /// Node frames that played silence while starved, which the clock skips.
  private var silentFrames: Int64 = 0
  /// The clock while the node is not running; `playerTime` is nil then.
  private var frozenFrames: Int64 = 0

  /// Playback requested by the caller.
  private(set) var wantsPlay = false
  /// The node is running and audible.
  private(set) var running = false
  private(set) var rate: Float = 1

  init(id: Int, module: T3PcmPlayerModule) {
    self.id = id
    self.module = module
    engine.attach(node)
    engine.attach(timeStretch)
    timeStretch.bypass = true
  }

  var currentTime: Double {
    startSeconds + Double(position()) / sampleRate
  }

  var buffering: Bool {
    wantsPlay && !running && !finished
  }

  private func position() -> Int64 {
    guard running, let nodeTime = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: nodeTime)
    else { return frozenFrames }
    let frames = Int64((Double(playerTime.sampleTime) * sampleRate / playerTime.sampleRate).rounded()) - silentFrames
    return min(max(frames, 0), scheduledFrames)
  }

  /// Opens `url`, replacing any stream; keeps whether playback was requested.
  func open(url: URL, startSeconds: Double, session: URLSession) {
    reset()
    self.url = url
    self.startSeconds = startSeconds
    var request = URLRequest(url: url)
    request.cachePolicy = .reloadIgnoringLocalCacheData
    let task = session.dataTask(with: request)
    self.task = task
    task.resume()
  }

  private func reset() {
    generation += 1
    task?.cancel()
    task = nil
    // Stop fires the completion of every buffer still scheduled; `generation` drops them.
    node.stop()
    running = false
    carry = nil
    pending = Data()
    receivedAny = false
    streamEnded = false
    finished = false
    scheduledFrames = 0
    playedFrames = 0
    silentFrames = 0
    frozenFrames = 0
  }

  func play() {
    wantsPlay = true
    if finished { return }
    startIfReady()
    module.emitStatus(self)
  }

  func pause() {
    let wasRunning = running
    wantsPlay = false
    halt()
    if wasRunning { engine.pause() }
    module.emitStatus(self)
  }

  /// Stops sound but keeps the stream and position, as when the system takes the audio away.
  func interrupt() {
    guard wantsPlay else { return }
    wantsPlay = false
    halt()
    module.emitStatus(self, pausedNatively: true)
  }

  func setRate(_ rate: Float) {
    self.rate = rate
    // The unit's only parameter. It lists 0.5 to 2 but also plays the faster read-aloud speeds.
    AudioUnitSetParameter(timeStretch.audioUnit, 0, kAudioUnitScope_Global, 0, rate, 0)
    timeStretch.bypass = rate == 1
    module.emitStatus(self)
  }

  func release() {
    wantsPlay = false
    reset()
    engine.stop()
  }

  /// The engine stopped itself after a route or format change, taking its scheduled audio with
  /// it; the stream is opened again where it was, as players that cannot seek it do.
  func engineConfigurationChanged(session: URLSession) {
    guard !finished, let url, scheduledFrames > 0 || task != nil else { return }
    let seconds = currentTime
    guard var components = URLComponents(url: url, resolvingAgainstBaseURL: false) else { return }
    components.queryItems = (components.queryItems ?? []).filter { $0.name != "at" } + [URLQueryItem(name: "at", value: String(seconds))]
    guard let reopened = components.url else { return }
    open(url: reopened, startSeconds: seconds, session: session)
    module.emitStatus(self)
  }

  func owns(_ engine: AVAudioEngine) -> Bool {
    engine === self.engine
  }

  /// The request failed before it reached the player, which keeps no reference to it.
  func dropTask() {
    task = nil
  }

  private func halt() {
    guard running else { return }
    frozenFrames = position()
    node.pause()
    running = false
  }

  // MARK: Stream

  func didReceive(response: URLResponse) -> PcmPlayerFailure? {
    guard let http = response as? HTTPURLResponse else {
      return PcmPlayerFailure(message: "Speech audio did not come over HTTP.", beforeAudio: true)
    }
    guard (200..<300).contains(http.statusCode) else {
      return PcmPlayerFailure(message: "Speech audio failed with HTTP \(http.statusCode).", beforeAudio: true)
    }
    // An environment without raw PCM ignores the format and sends MP3, which must not play as PCM.
    guard (http.mimeType ?? "").lowercased() == "audio/pcm" else {
      return PcmPlayerFailure(message: "The environment did not send raw PCM.", beforeAudio: true)
    }
    let rate = http.value(forHTTPHeaderField: "x-audio-sample-rate").flatMap(Double.init) ?? 24_000
    let channels = http.value(forHTTPHeaderField: "x-audio-channels").flatMap(Int.init) ?? 1
    guard channels == 1, rate >= 8_000, rate <= 192_000 else {
      return PcmPlayerFailure(message: "Unsupported PCM format.", beforeAudio: true)
    }
    if let start = http.value(forHTTPHeaderField: "x-audio-start-seconds").flatMap(Double.init) {
      startSeconds = start
    }
    if format?.sampleRate != rate {
      guard let next = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: rate, channels: 1, interleaved: false)
      else { return PcmPlayerFailure(message: "Unsupported PCM format.", beforeAudio: true) }
      engine.stop()
      engine.disconnectNodeOutput(node)
      engine.disconnectNodeOutput(timeStretch)
      engine.connect(node, to: timeStretch, format: next)
      engine.connect(timeStretch, to: engine.mainMixerNode, format: next)
      engine.prepare()
      format = next
    }
    sampleRate = rate
    return nil
  }

  func didReceive(data: Data) {
    guard !data.isEmpty else { return }
    receivedAny = true
    var bytes = data
    if let carried = carry {
      bytes.insert(carried, at: 0)
      carry = nil
    }
    // A sample can be split across reads.
    if bytes.count % 2 == 1 { carry = bytes.removeLast() }
    pending.append(bytes)
    pump()
  }

  /// Returns a failure to report, or nil once the stream ended cleanly.
  func didComplete(error: Error?) -> PcmPlayerFailure? {
    task = nil
    if let error {
      return PcmPlayerFailure(message: error.localizedDescription, beforeAudio: !receivedAny)
    }
    streamEnded = true
    pump()
    finishIfDone()
    return nil
  }

  private func pump() {
    guard let format else { return }
    let ahead = scheduledFrames - playedFrames
    let threshold = Int(sampleRate * (ahead == 0 ? jitterSeconds : chunkSeconds)) * 2
    if pending.count >= threshold || (streamEnded && !pending.isEmpty) {
      schedule(pending, format: format)
      pending = Data()
    }
    startIfReady()
  }

  private func schedule(_ bytes: Data, format: AVAudioFormat) {
    let frames = bytes.count / 2
    guard frames > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)),
      let channel = buffer.floatChannelData?[0]
    else { return }
    buffer.frameLength = AVAudioFrameCount(frames)
    bytes.withUnsafeBytes { raw in
      for index in 0..<frames {
        let sample = Int16(littleEndian: raw.loadUnaligned(fromByteOffset: index * 2, as: Int16.self))
        channel[index] = Float(sample) / 32_768
      }
    }
    scheduledFrames += Int64(frames)
    let current = generation
    node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
      guard let self else { return }
      self.module.queue.async { self.didPlay(frames: Int64(frames), generation: current) }
    }
  }

  private func didPlay(frames: Int64, generation: Int) {
    guard generation == self.generation else { return }
    playedFrames += frames
    guard playedFrames >= scheduledFrames else { return }
    if streamEnded && pending.isEmpty {
      finishIfDone()
      return
    }
    // Starved: pause the timeline so the clock does not run ahead over silence.
    guard running else { return }
    if let nodeTime = node.lastRenderTime, let playerTime = node.playerTime(forNodeTime: nodeTime) {
      let frames = Int64((Double(playerTime.sampleTime) * sampleRate / playerTime.sampleRate).rounded()) - silentFrames
      silentFrames += max(0, frames - scheduledFrames)
    }
    frozenFrames = scheduledFrames
    node.pause()
    running = false
    module.emitStatus(self)
  }

  private func startIfReady() {
    guard wantsPlay, !running, !finished, format != nil else { return }
    let ahead = scheduledFrames - playedFrames
    guard ahead >= Int64(sampleRate * jitterSeconds) || (streamEnded && pending.isEmpty && ahead > 0) else { return }
    do {
      if !engine.isRunning { try engine.start() }
    } catch {
      wantsPlay = false
      module.fail(self, PcmPlayerFailure(message: error.localizedDescription, beforeAudio: false))
      return
    }
    node.play()
    running = true
    module.emitStatus(self)
  }

  private func finishIfDone() {
    guard streamEnded, pending.isEmpty, playedFrames >= scheduledFrames, !finished else { return }
    frozenFrames = scheduledFrames
    finished = true
    running = false
    node.stop()
    engine.pause()
    module.emitStatus(self)
    module.emit("onFinish", ["id": id])
  }
}

/// Streams raw mono s16le PCM over one HTTP request into AVAudioEngine, so read aloud starts
/// without AVPlayer's probe, reconnect, and MP3 pre-roll. The audio session is configured and
/// activated by JS (`audioSession.ts`) before `play`, as for expo-audio players.
public final class T3PcmPlayerModule: Module {
  fileprivate let queue = DispatchQueue(label: "t3.pcm-player")
  /// Events leave the state queue, so a listener calling back in cannot deadlock on it.
  private let events = DispatchQueue(label: "t3.pcm-player.events")
  private var players: [Int: PcmStreamPlayer] = [:]
  private var nextId = 1
  private var session: URLSession?
  private var observers: [NSObjectProtocol] = []

  public func definition() -> ModuleDefinition {
    Name("T3PcmPlayer")
    Events("onStatusChange", "onFinish", "onError")

    OnCreate {
      self.observe()
    }

    Function("create") { () -> Int in
      self.queue.sync {
        let player = PcmStreamPlayer(id: self.nextId, module: self)
        self.nextId += 1
        self.players[player.id] = player
        return player.id
      }
    }

    /// Opens the stream at `url`, whose first sample plays at `startSeconds` unless it says otherwise.
    Function("open") { (id: Int, url: URL, startSeconds: Double) in
      self.queue.sync {
        guard let player = self.players[id] else { return }
        player.open(url: url, startSeconds: startSeconds, session: self.urlSession())
        self.emitStatus(player)
      }
    }

    Function("play") { (id: Int) in
      self.queue.sync { self.players[id]?.play() }
    }

    Function("pause") { (id: Int) in
      self.queue.sync { self.players[id]?.pause() }
    }

    Function("setPlaybackRate") { (id: Int, rate: Double) in
      self.queue.sync { self.players[id]?.setRate(Float(min(max(rate, 1.0 / 32), 32))) }
    }

    Function("getStatus") { (id: Int) -> [String: Any] in
      self.queue.sync {
        guard let player = self.players[id] else { return ["currentTime": 0, "playing": false, "buffering": false, "playbackRate": 1] }
        return self.status(player)
      }
    }

    Function("release") { (id: Int) in
      self.queue.sync {
        self.players.removeValue(forKey: id)?.release()
      }
    }

    OnDestroy {
      self.queue.sync {
        for player in self.players.values { player.release() }
        self.players.removeAll()
        self.session?.invalidateAndCancel()
        self.session = nil
      }
      for observer in self.observers { NotificationCenter.default.removeObserver(observer) }
      self.observers.removeAll()
    }
  }

  private func urlSession() -> URLSession {
    if let session { return session }
    let configuration = URLSessionConfiguration.default
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.urlCache = nil
    let delegateQueue = OperationQueue()
    delegateQueue.maxConcurrentOperationCount = 1
    delegateQueue.underlyingQueue = queue
    let session = URLSession(configuration: configuration, delegate: SessionDelegate(module: self), delegateQueue: delegateQueue)
    self.session = session
    return session
  }

  private func observe() {
    let center = NotificationCenter.default
    observers.append(
      center.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] note in
        guard let self,
          let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
          AVAudioSession.InterruptionType(rawValue: raw) == .began
        else { return }
        self.queue.async {
          for player in self.players.values { player.interrupt() }
        }
      })
    // Pause when headphones are unplugged, as AVPlayer does, rather than play from the speaker.
    observers.append(
      center.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: nil) { [weak self] note in
        guard let self,
          let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
          AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable
        else { return }
        self.queue.async {
          for player in self.players.values { player.interrupt() }
        }
      })
    observers.append(
      center.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: nil) { [weak self] note in
        guard let self, let engine = note.object as? AVAudioEngine else { return }
        self.queue.async {
          let session = self.urlSession()
          // Other modules run engines of their own.
          for player in self.players.values where player.owns(engine) {
            player.engineConfigurationChanged(session: session)
          }
        }
      })
  }

  fileprivate func status(_ player: PcmStreamPlayer) -> [String: Any] {
    [
      "currentTime": player.currentTime,
      "playing": player.running,
      "buffering": player.buffering,
      "playbackRate": Double(player.rate),
    ]
  }

  fileprivate func emitStatus(_ player: PcmStreamPlayer, pausedNatively: Bool = false) {
    var body = status(player)
    body["id"] = player.id
    body["pausedNatively"] = pausedNatively
    emit("onStatusChange", body)
  }

  fileprivate func emit(_ name: String, _ body: [String: Any]) {
    events.async { [weak self] in self?.sendEvent(name, body) }
  }

  fileprivate func fail(_ player: PcmStreamPlayer, _ failure: PcmPlayerFailure) {
    emit("onError", ["id": player.id, "message": failure.message, "beforeAudio": failure.beforeAudio])
    emitStatus(player)
  }

  private func player(for task: URLSessionTask) -> PcmStreamPlayer? {
    players.values.first { $0.task === task }
  }

  // Delegate callbacks arrive on `queue`.

  fileprivate func didReceive(task: URLSessionDataTask, response: URLResponse) -> URLSession.ResponseDisposition {
    guard let player = player(for: task) else { return .cancel }
    if let failure = player.didReceive(response: response) {
      player.dropTask()
      player.pause()
      fail(player, failure)
      return .cancel
    }
    return .allow
  }

  fileprivate func didReceive(task: URLSessionDataTask, data: Data) {
    player(for: task)?.didReceive(data: data)
  }

  fileprivate func didComplete(task: URLSessionTask, error: Error?) {
    // A replaced or released stream is cancelled and no longer matches a player.
    guard let player = player(for: task) else { return }
    if let failure = player.didComplete(error: error) {
      player.pause()
      fail(player, failure)
    }
  }
}

private final class SessionDelegate: NSObject, URLSessionDataDelegate {
  private weak var module: T3PcmPlayerModule?

  init(module: T3PcmPlayerModule) {
    self.module = module
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    completionHandler(module?.didReceive(task: dataTask, response: response) ?? .cancel)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    module?.didReceive(task: dataTask, data: data)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    module?.didComplete(task: task, error: error)
  }
}
