Pod::Spec.new do |s|
  s.name = 'T3PcmPlayer'
  s.version = '1.0.0'
  s.summary = 'Streaming raw PCM player for T3 Code read aloud.'
  s.description = 'AVPlayer probes and reconnects a live HTTP stream and pre-rolls MP3 before it plays. This module reads raw PCM over one request and plays it through AVAudioEngine as it arrives.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.swift'
end
