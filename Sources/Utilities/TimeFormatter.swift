import Foundation

enum TimeFormatter {
    static func format(_ seconds: TimeInterval) -> String {
        guard seconds.isFinite, !seconds.isNaN, seconds >= 0 else { return "0:00" }
        let totalSeconds = Int(seconds.rounded(.down))
        let hours = totalSeconds / 3600
        let minutes = (totalSeconds % 3600) / 60
        let secs = totalSeconds % 60

        if hours > 0 {
            return String(format: "%d:%02d:%02d", hours, minutes, secs)
        } else {
            return String(format: "%d:%02d", minutes, secs)
        }
    }

    /// Parses YouTube duration strings strictly in `MM:SS` or `HH:MM:SS` format into `TimeInterval`.
    /// Rejects bare numbers (such as release years like "2025") so they are never mistaken for seconds.
    static func parseYouTubeDuration(_ text: String?) -> TimeInterval {
        guard let text = text?.trimmingCharacters(in: .whitespacesAndNewlines),
              text.contains(":") else {
            return 0
        }

        let rawParts = text.split(separator: ":")
        guard rawParts.count == 2 || rawParts.count == 3 else { return 0 }

        let parts = rawParts.compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
        guard parts.count == rawParts.count,
              parts.allSatisfy({ $0 >= 0 }) else {
            return 0
        }

        switch parts.count {
        case 2:
            let minutes = parts[0]
            let seconds = parts[1]
            guard seconds < 60 else { return 0 }
            return TimeInterval(minutes * 60 + seconds)
        case 3:
            let hours = parts[0]
            let minutes = parts[1]
            let seconds = parts[2]
            guard minutes < 60, seconds < 60 else { return 0 }
            return TimeInterval(hours * 3600 + minutes * 60 + seconds)
        default:
            return 0
        }
    }
}
