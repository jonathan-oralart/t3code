Pod::Spec.new do |s|
  s.name = 'T3ReadAloudTables'
  s.version = '1.0.0'
  s.summary = 'Word highlights in Markdown tables for T3 Code read aloud.'
  s.description = 'react-native-enriched-markdown tints a whole table when any of it is highlighted. This module draws the highlighted row and word in its iOS table view instead.'
  s.author = 'T3 Tools'
  s.homepage = 'https://t3tools.com'
  s.platform = :ios, '18.0'
  s.source = { :path => '.' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files = '*.{h,m,swift}'
end
