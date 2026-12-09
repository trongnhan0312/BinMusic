import SwiftData
import SwiftUI

@main
struct BinMusicApp: App {
    let modelContainer: ModelContainer

    init() {
        do {
            let schema = Schema([
                Playlist.self,
                Track.self
            ])
            let config = ModelConfiguration(schema: schema, isStoredInMemoryOnly: false)
            self.modelContainer = try ModelContainer(for: schema, configurations: [config])
        } catch {
            fatalError("Failed to initialize SwiftData ModelContainer: \(error)")
        }
    }

    var body: some Scene {
        WindowGroup {
            MainTabView()
                .preferredColorScheme(.dark)
        }
        .modelContainer(modelContainer)
    }
}
