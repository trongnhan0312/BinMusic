import Foundation

struct LyricWord: Identifiable, Sendable, Hashable {
    let id: Int
    let text: String
    let startTime: TimeInterval
    let endTime: TimeInterval
}

struct LyricLine: Identifiable, Sendable, Hashable {
    let id: Int
    let time: TimeInterval?
    let endTime: TimeInterval?
    let text: String
    let words: [LyricWord]
}

struct TrackLyrics: Sendable {
    let lines: [LyricLine]
    let isSynced: Bool
    let source: String
}

actor LyricsService {
    static let shared = LyricsService()

    private struct LRCLibHit: Decodable {
        let trackName: String?
        let artistName: String?
        let duration: Double?
        let syncedLyrics: String?
        let plainLyrics: String?
    }

    private var cache: [String: TrackLyrics] = [:]
    private let session: URLSession

    private init(session: URLSession = .shared) {
        self.session = session
    }

    func fetchLyrics(for track: Track) async -> TrackLyrics? {
        if let cached = cache[track.videoID] {
            return cached
        }

        let cleanedTitle = Self.cleanTitle(track.title)
        let cleanedArtist = Self.cleanArtist(track.channelName)

        if let result = await queryLRCLib(query: "\(cleanedTitle) \(cleanedArtist)", duration: track.duration) {
            cache[track.videoID] = result
            return result
        }

        if let result = await queryLRCLib(query: cleanedTitle, duration: track.duration) {
            cache[track.videoID] = result
            return result
        }

        return nil
    }

    func clearCache() {
        cache.removeAll()
    }

    private func queryLRCLib(query: String, duration: TimeInterval) async -> TrackLyrics? {
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty,
              var components = URLComponents(string: "https://lrclib.net/api/search") else {
            return nil
        }
        components.queryItems = [URLQueryItem(name: "q", value: trimmed)]
        guard let url = components.url else { return nil }

        var request = URLRequest(url: url)
        request.setValue("BinMusic/2.0 (iOS)", forHTTPHeaderField: "User-Agent")
        request.timeoutInterval = 10

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse,
                  (200...299).contains(http.statusCode) else {
                return nil
            }

            let hits = try JSONDecoder().decode([LRCLibHit].self, from: data)
            guard !hits.isEmpty else { return nil }

            let syncedCandidates = hits.filter { ($0.syncedLyrics?.isEmpty == false) }
            if let bestSynced = pickClosest(syncedCandidates, targetDuration: duration),
               let rawLRC = bestSynced.syncedLyrics {
                let parsed = Self.parseLRC(rawLRC)
                if !parsed.isEmpty {
                    return TrackLyrics(lines: parsed, isSynced: true, source: "LRCLib")
                }
            }

            let plainCandidates = hits.filter { ($0.plainLyrics?.isEmpty == false) }
            if let bestPlain = pickClosest(plainCandidates, targetDuration: duration),
               let rawPlain = bestPlain.plainLyrics {
                let lines = rawPlain
                    .components(separatedBy: .newlines)
                    .enumerated()
                    .map {
                        LyricLine(
                            id: $0.offset,
                            time: nil,
                            endTime: nil,
                            text: $0.element.trimmingCharacters(in: .whitespaces),
                            words: []
                        )
                    }
                    .filter { !$0.text.isEmpty }
                if !lines.isEmpty {
                    return TrackLyrics(lines: lines, isSynced: false, source: "LRCLib")
                }
            }

            return nil
        } catch {
            return nil
        }
    }

    private func pickClosest(_ hits: [LRCLibHit], targetDuration: TimeInterval) -> LRCLibHit? {
        guard !hits.isEmpty else { return nil }
        guard targetDuration > 0 else { return hits.first }

        let sorted = hits.sorted { lhs, rhs in
            let lDiff = abs((lhs.duration ?? targetDuration) - targetDuration)
            let rDiff = abs((rhs.duration ?? targetDuration) - targetDuration)
            return lDiff < rDiff
        }

        if let best = sorted.first, let hitDuration = best.duration, abs(hitDuration - targetDuration) <= 20 {
            return best
        }
        return sorted.first
    }

    // MARK: - LRC & Word-by-Word Parser

    private static func parseLRC(_ lrc: String) -> [LyricLine] {
        let linePattern = #"\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]"#
        guard let lineRegex = try? NSRegularExpression(pattern: linePattern) else { return [] }

        var rawEntries: [(TimeInterval, String)] = []

        for line in lrc.components(separatedBy: .newlines) {
            let nsLine = line as NSString
            let matches = lineRegex.matches(in: line, range: NSRange(location: 0, length: nsLine.length))
            guard !matches.isEmpty else { continue }

            let lastMatchEnd = matches.last!.range.upperBound
            let lyricText = nsLine.substring(from: lastMatchEnd).trimmingCharacters(in: .whitespaces)
            guard !lyricText.isEmpty else { continue }

            for match in matches {
                let timestamp = parseTimestamp(nsLine: nsLine, match: match)
                rawEntries.append((timestamp, lyricText))
            }
        }

        rawEntries.sort { $0.0 < $1.0 }

        var result: [LyricLine] = []
        for idx in 0..<rawEntries.count {
            let startTime = rawEntries[idx].0
            let rawText = rawEntries[idx].1
            let nextStart = (idx + 1 < rawEntries.count) ? rawEntries[idx + 1].0 : (startTime + 5.0)
            let estimatedNaturalDuration = max(1.8, min(6.5, Double(rawText.count) * 0.11))
            let endTime = max(startTime + 0.6, min(nextStart, startTime + estimatedNaturalDuration))

            let (cleanText, words) = buildWordTimings(rawText: rawText, startTime: startTime, endTime: endTime)
            result.append(
                LyricLine(
                    id: idx,
                    time: startTime,
                    endTime: endTime,
                    text: cleanText,
                    words: words
                )
            )
        }
        return result
    }

    /// Supports Enhanced LRC `<mm:ss.xx>word` timestamps and falls back to smooth proportional word timings.
    private static func buildWordTimings(
        rawText: String,
        startTime: TimeInterval,
        endTime: TimeInterval
    ) -> (String, [LyricWord]) {
        let wordTagPattern = #"<(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?>"#
        if let wordRegex = try? NSRegularExpression(pattern: wordTagPattern) {
            let nsText = rawText as NSString
            let matches = wordRegex.matches(in: rawText, range: NSRange(location: 0, length: nsText.length))
            if !matches.isEmpty {
                var parsedWords: [LyricWord] = []
                var cleanTokens: [String] = []
                for i in 0..<matches.count {
                    let wordStart = parseTimestamp(nsLine: nsText, match: matches[i])
                    let contentStart = matches[i].range.upperBound
                    let contentEnd = (i + 1 < matches.count) ? matches[i + 1].range.location : nsText.length
                    let segment = nsText.substring(with: NSRange(location: contentStart, length: max(0, contentEnd - contentStart)))
                        .trimmingCharacters(in: .whitespaces)
                    guard !segment.isEmpty else { continue }
                    let wordEnd = (i + 1 < matches.count)
                        ? parseTimestamp(nsLine: nsText, match: matches[i + 1])
                        : max(wordStart + 0.35, endTime)
                    parsedWords.append(LyricWord(id: parsedWords.count, text: segment, startTime: wordStart, endTime: wordEnd))
                    cleanTokens.append(segment)
                }
                if !parsedWords.isEmpty {
                    return (cleanTokens.joined(separator: " "), parsedWords)
                }
            }
        }

        // Standard LRC: distribute time proportionally across words by character weight
        let tokens = rawText.split(whereSeparator: \.isWhitespace).map(String.init)
        guard !tokens.isEmpty else { return (rawText, []) }

        let totalDuration = max(0.5, endTime - startTime)
        let weights = tokens.map { Double(max($0.count, 2)) }
        let totalWeight = weights.reduce(0, +)

        var words: [LyricWord] = []
        var cursor = startTime
        for (idx, token) in tokens.enumerated() {
            let span = totalDuration * (weights[idx] / totalWeight)
            let wEnd = cursor + span
            words.append(LyricWord(id: idx, text: token, startTime: cursor, endTime: wEnd))
            cursor = wEnd
        }
        return (rawText, words)
    }

    private static func parseTimestamp(nsLine: NSString, match: NSTextCheckingResult) -> TimeInterval {
        let mins = Double(nsLine.substring(with: match.range(at: 1))) ?? 0
        let secs = Double(nsLine.substring(with: match.range(at: 2))) ?? 0
        var frac: Double = 0
        if match.range(at: 3).location != NSNotFound {
            let fracStr = nsLine.substring(with: match.range(at: 3))
            if fracStr.count == 2 {
                frac = (Double(fracStr) ?? 0) / 100.0
            } else if fracStr.count == 3 {
                frac = (Double(fracStr) ?? 0) / 1000.0
            } else if fracStr.count == 1 {
                frac = (Double(fracStr) ?? 0) / 10.0
            }
        }
        return mins * 60.0 + secs + frac
    }

    // MARK: - Title / Artist Cleaning

    private static func cleanTitle(_ title: String) -> String {
        var result = title
        let patterns = [
            #"\s*[\(\[](?:official\s*(?:music\s*)?video|official\s*audio|official\s*mv|mv|m/v|lyrics?|lyric\s*video|hd|4k|audio|visualizer|live)[^\)\]]*[\)\]]"#,
            #"\s*\|\s*.*$"#,
            #"\s*-\s*(?:official\s*(?:music\s*)?video|official\s*mv|mv)\s*$"#
        ]
        for pattern in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) {
                let range = NSRange(result.startIndex..<result.endIndex, in: result)
                result = regex.stringByReplacingMatches(in: result, range: range, withTemplate: "")
            }
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func cleanArtist(_ channel: String) -> String {
        var result = channel
        let suffixes = [" - Topic", "VEVO", " Official", " Music"]
        for suffix in suffixes {
            if result.lowercased().hasSuffix(suffix.lowercased()) {
                result = String(result.dropLast(suffix.count))
            }
        }
        return result.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
