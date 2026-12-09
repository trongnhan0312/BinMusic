import SwiftUI

struct SettingsView: View {
    @AppStorage(AudioStreamResolver.customApiBaseURLKey) private var customApiBaseURL: String = ""
    @State private var player = AudioPlayerManager.shared
    @State private var downloads = DownloadManager.shared
    @State private var auth = YouTubeAuthManager.shared

    @State private var showingYouTubeLogin = false
    @State private var isTestingConnection = false
    @State private var testStatusMessage: String?
    @State private var testSucceeded = false
    @State private var cachedURLCount = 0
    @State private var cacheClearedNotice = false
    @State private var refreshNotice = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    if auth.isLoggedIn {
                        HStack(spacing: 10) {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(.green)
                                .font(.title3)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Đã kết nối YouTube")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.green)
                                Text("Trang chủ đang đồng bộ đề xuất theo tài khoản của bạn.")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                        }
                        .padding(.vertical, 2)

                        Button {
                            auth.triggerHomeRefresh()
                            showRefreshNotice()
                        } label: {
                            Label("Làm mới Trang chủ", systemImage: "arrow.clockwise")
                        }

                        if refreshNotice {
                            Text("Đã yêu cầu làm mới dữ liệu Trang chủ.")
                                .font(.caption)
                                .foregroundStyle(Color.accentColor)
                        }

                        Button(role: .destructive) {
                            auth.logout()
                        } label: {
                            Label("Đăng xuất", systemImage: "rectangle.portrait.and.arrow.right")
                        }
                    } else {
                        Button {
                            showingYouTubeLogin = true
                        } label: {
                            HStack(spacing: 10) {
                                Image(systemName: "play.rectangle.fill")
                                    .font(.title3)
                                    .foregroundStyle(.red)
                                Text("Login by YouTube")
                                    .font(.headline)
                                    .foregroundStyle(.primary)
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                            }
                            .padding(.vertical, 4)
                        }
                    }
                } header: {
                    Text("Tài khoản YouTube")
                } footer: {
                    if !auth.isLoggedIn {
                        Text("Tùy chọn — dùng để đồng bộ nhạc và video đề xuất ở Trang chủ.")
                    }
                }

                Section {
                    HStack(spacing: 14) {
                        Image("BrandLogo")
                            .resizable()
                            .scaledToFit()
                            .frame(width: 52, height: 52)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))

                        VStack(alignment: .leading, spacing: 3) {
                            Text("BinMusic")
                                .font(.headline)
                            Text("Phiên bản 2.0.0 • Cảm hứng từ ytm-rs")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.vertical, 4)
                }

                Section {
                    Toggle(isOn: $player.isAutoplayEnabled) {
                        Label("Tự động phát tiếp (Autoplay)", systemImage: "infinity")
                    }

                    Toggle(isOn: $player.isSponsorBlockEnabled) {
                        Label("SponsorBlock (Bỏ qua đoạn không phải nhạc)", systemImage: "forward.end.alt.fill")
                    }
                } header: {
                    Text("Phát nhạc thông minh")
                } footer: {
                    Text("SponsorBlock tự động tua qua đoạn giới thiệu, nói chuyện, quảng cáo lồng ghép trong MV. Autoplay tự nối bài hát tương tự khi hết hàng chờ.")
                }

                Section {
                    TextField("https://your-server.example.com", text: $customApiBaseURL)
                        .keyboardType(.URL)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()

                    Button {
                        testConnection()
                    } label: {
                        HStack {
                            Label("Kiểm tra kết nối", systemImage: "network")
                            Spacer()
                            if isTestingConnection {
                                ProgressView()
                            }
                        }
                    }
                    .disabled(customApiBaseURL.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isTestingConnection)

                    if let testStatusMessage {
                        HStack(spacing: 8) {
                            Image(systemName: testSucceeded ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                .foregroundStyle(testSucceeded ? .green : .orange)
                            Text(testStatusMessage)
                                .font(.caption)
                                .foregroundStyle(testSucceeded ? .green : .orange)
                        }
                    }
                } header: {
                    Text("Backend dự phòng (yt-dlp API)")
                } footer: {
                    Text("Tùy chọn: Nếu để trống, BinMusic tự tách luồng âm thanh trên iPhone bằng YouTubeKit. Nếu nhập URL server FastAPI, ứng dụng sẽ ưu tiên gọi GET {URL}/audio?v={videoID}.")
                }

                Section {
                    LabeledContent("Nhạc tải Offline", value: "\(downloads.records.count) bài (\(downloads.totalStorageFormatted))")

                    if !downloads.records.isEmpty {
                        Button(role: .destructive) {
                            downloads.deleteAllDownloads()
                        } label: {
                            Label("Xóa toàn bộ nhạc tải Offline", systemImage: "trash")
                        }
                    }

                    LabeledContent("Cache URL trong RAM", value: "\(cachedURLCount)")

                    Button(role: .destructive) {
                        clearCache()
                    } label: {
                        Label("Xóa cache URL & lời bài hát", systemImage: "arrow.triangle.2.circlepath")
                    }

                    if cacheClearedNotice {
                        Text("Đã xóa toàn bộ bộ nhớ đệm.")
                            .font(.caption)
                            .foregroundStyle(.green)
                    }
                } header: {
                    Text("Lưu trữ & Bộ nhớ đệm")
                }

                Section("Hỗ trợ thiết bị") {
                    LabeledContent("CarPlay & Màn hình khóa", value: "Now Playing chuẩn iOS")
                    LabeledContent("Tải trước bài kế tiếp", value: "Đang bật")
                }

                if player.currentTrack != nil {
                    Section {
                        Color.clear
                            .frame(height: 70)
                            .listRowBackground(Color.clear)
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(AppTheme.background)
            .navigationTitle("Cài đặt")
            .sheet(isPresented: $showingYouTubeLogin) {
                YouTubeLoginSheet()
            }
            .task {
                await refreshCacheCount()
            }
        }
    }

    private func showRefreshNotice() {
        refreshNotice = true
        Task {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            await MainActor.run {
                refreshNotice = false
            }
        }
    }

    private func testConnection() {
        isTestingConnection = true
        testStatusMessage = nil

        let targetURL = customApiBaseURL
        Task {
            do {
                let message = try await AudioStreamResolver.shared.testCustomAPI(baseURLString: targetURL)
                await MainActor.run {
                    testSucceeded = true
                    testStatusMessage = message
                    isTestingConnection = false
                }
            } catch {
                await MainActor.run {
                    testSucceeded = false
                    testStatusMessage = error.localizedDescription
                    isTestingConnection = false
                }
            }
        }
    }

    private func clearCache() {
        Task {
            await AudioStreamResolver.shared.clearCache()
            await LyricsService.shared.clearCache()
            await SponsorBlockService.shared.clearCache()
            await MainActor.run {
                ArtworkCache.shared.clear()
            }
            await refreshCacheCount()
            await MainActor.run {
                cacheClearedNotice = true
            }
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            await MainActor.run {
                cacheClearedNotice = false
            }
        }
    }

    private func refreshCacheCount() async {
        let count = await AudioStreamResolver.shared.cachedItemCount()
        await MainActor.run {
            cachedURLCount = count
        }
    }
}
