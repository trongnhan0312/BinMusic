import SwiftData
import SwiftUI

struct MainTabView: View {
    @Environment(\.modelContext) private var modelContext
    @State private var player = AudioPlayerManager.shared
    @State private var selectedTab: Int = 0
    @State private var showingFullPlayer: Bool = false

    var body: some View {
        ZStack(alignment: .bottom) {
            TabView(selection: $selectedTab) {
                HomeView()
                    .tabItem {
                        Label("Trang chủ", systemImage: "house.fill")
                    }
                    .tag(0)

                SearchView()
                    .tabItem {
                        Label("Tìm kiếm", systemImage: "magnifyingglass")
                    }
                    .tag(1)

                LibraryView()
                    .tabItem {
                        Label("Thư viện", systemImage: "music.note.list")
                    }
                    .tag(2)

                SettingsView()
                    .tabItem {
                        Label("Cài đặt", systemImage: "gearshape.fill")
                    }
                    .tag(3)
            }

            if player.currentTrack != nil {
                MiniPlayerBar(player: player) {
                    showingFullPlayer = true
                }
                .padding(.bottom, 52)
            }
        }
        .onAppear {
            Playlist.ensureDefaultFavoritesExists(in: modelContext)
        }
        .sheet(isPresented: $showingFullPlayer) {
            FullPlayerView(player: player)
        }
        .alert(
            "Lỗi phát nhạc",
            isPresented: Binding(
                get: { player.errorMessage != nil },
                set: { if !$0 { player.errorMessage = nil } }
            )
        ) {
            Button("OK", role: .cancel) {
                player.errorMessage = nil
            }
        } message: {
            Text(player.errorMessage ?? "")
        }
    }
}
