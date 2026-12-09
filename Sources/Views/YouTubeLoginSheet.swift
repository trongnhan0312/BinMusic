import SwiftUI
import WebKit

struct YouTubeLoginSheet: View {
    @Environment(\.dismiss) private var dismiss

    @State private var isLoadingPage = true
    @State private var showingManualCookieSheet = false
    @State private var manualCookieInput = ""
    @State private var manualCookieError: String?

    private let loginURL = URL(string: "https://accounts.google.com/ServiceLogin?service=youtube&continue=https://music.youtube.com/")!

    var body: some View {
        NavigationStack {
            ZStack(alignment: .top) {
                YouTubeLoginWebView(
                    url: loginURL,
                    isLoading: $isLoadingPage,
                    onAuthSuccess: { cookieHeader, sapisid in
                        YouTubeAuthManager.shared.saveSession(
                            cookieHeader: cookieHeader,
                            sapisid: sapisid
                        )
                        dismiss()
                    }
                )

                if isLoadingPage {
                    ProgressView()
                        .progressViewStyle(.linear)
                        .tint(Color.accentColor)
                }
            }
            .navigationTitle("Đăng nhập YouTube")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Đóng") {
                        dismiss()
                    }
                }

                ToolbarItem(placement: .topBarTrailing) {
                    Button("Nhập Cookie thủ công") {
                        manualCookieError = nil
                        showingManualCookieSheet = true
                    }
                    .font(.caption.weight(.semibold))
                }
            }
            .sheet(isPresented: $showingManualCookieSheet) {
                manualCookieEditorSheet
            }
        }
    }

    private var manualCookieEditorSheet: some View {
        NavigationStack {
            Form {
                Section {
                    TextEditor(text: $manualCookieInput)
                        .font(.system(.caption, design: .monospaced))
                        .frame(minHeight: 140)
                        .autocorrectionDisabled()
                        .textInputAutocapitalization(.never)
                } header: {
                    Text("Dán chuỗi Cookie từ trình duyệt")
                } footer: {
                    Text("Chuỗi Cookie cần có SAPISID (hoặc __Secure-3PAPISID). Dữ liệu chỉ được lưu an toàn trong iOS Keychain trên thiết bị của bạn.")
                }

                if let manualCookieError {
                    Section {
                        Text(manualCookieError)
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("Nhập Cookie thủ công")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Hủy") {
                        showingManualCookieSheet = false
                    }
                }

                ToolbarItem(placement: .confirmationAction) {
                    Button("Lưu") {
                        if YouTubeAuthManager.shared.saveManualCookie(manualCookieInput) {
                            showingManualCookieSheet = false
                            dismiss()
                        } else {
                            manualCookieError = "Không tìm thấy SAPISID hoặc __Secure-3PAPISID trong chuỗi Cookie đã dán."
                        }
                    }
                    .fontWeight(.semibold)
                    .disabled(manualCookieInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

private struct YouTubeLoginWebView: UIViewRepresentable {
    let url: URL
    @Binding var isLoading: Bool
    let onAuthSuccess: (String, String) -> Void

    private static let mobileSafariUserAgent =
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"

    func makeCoordinator() -> Coordinator {
        Coordinator(isLoading: $isLoading, onAuthSuccess: onAuthSuccess)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.customUserAgent = Self.mobileSafariUserAgent
        webView.allowsBackForwardNavigationGestures = true
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate {
        @Binding var isLoading: Bool
        let onAuthSuccess: (String, String) -> Void
        private var hasCompletedAuth = false

        init(isLoading: Binding<Bool>, onAuthSuccess: @escaping (String, String) -> Void) {
            self._isLoading = isLoading
            self.onAuthSuccess = onAuthSuccess
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            isLoading = true
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            isLoading = false
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            isLoading = false
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            isLoading = false
            guard !hasCompletedAuth else { return }

            webView.configuration.websiteDataStore.httpCookieStore.getAllCookies { [weak self] cookies in
                guard let self, !self.hasCompletedAuth else { return }

                let relevantCookies = cookies.filter { cookie in
                    let domain = cookie.domain.lowercased()
                    return domain.hasSuffix("youtube.com") || domain.hasSuffix("google.com")
                }

                // Prefer youtube.com cookies when duplicate names exist
                var cookieMap: [String: String] = [:]
                for cookie in relevantCookies where cookie.domain.lowercased().hasSuffix("google.com") {
                    cookieMap[cookie.name] = cookie.value
                }
                for cookie in relevantCookies where cookie.domain.lowercased().hasSuffix("youtube.com") {
                    cookieMap[cookie.name] = cookie.value
                }

                guard let sapisid = cookieMap["SAPISID"] ?? cookieMap["__Secure-3PAPISID"],
                      !sapisid.isEmpty,
                      let loginInfo = cookieMap["LOGIN_INFO"],
                      !loginInfo.isEmpty else {
                    return
                }

                let cookieHeader = cookieMap
                    .map { "\($0.key)=\($0.value)" }
                    .sorted()
                    .joined(separator: "; ")

                self.hasCompletedAuth = true
                Task { @MainActor in
                    self.onAuthSuccess(cookieHeader, sapisid)
                }
            }
        }
    }
}
