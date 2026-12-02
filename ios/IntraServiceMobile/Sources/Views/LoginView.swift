import SwiftUI
import UIKit

struct LoginView: View {
    @ObservedObject var repository: IntraRepository
    @ObservedObject var locationService: LocationService

    @State private var login: String = ""
    @State private var password: String = ""
    @State private var rememberMe: Bool = true
    @State private var showPassword: Bool = false
    @State private var isLoading: Bool = false
    @State private var errorMessage: String?
    @State private var showVpnHint: Bool = false

    var body: some View {
        ScrollView {
            VStack(spacing: 16) {
                VStack(spacing: 8) {
                    Image("ic_app_logo_mark")
                        .resizable()
                        .scaledToFit()
                        .frame(width: 68, height: 68)
                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                        .shadow(color: IntraColors.brandBlueDeep.opacity(0.22), radius: 12, y: 6)

                    Text("IntraService Mobile")
                        .font(.title.bold())
                        .foregroundColor(IntraColors.textPrimary)

                    IntraPill(text: "Мобильное рабочее место инженера", fg: IntraColors.skyText, bg: IntraColors.skyTint)
                }
                .padding(.top, 16)

                if let notice = repository.forcedLogoutNotice {
                    Text(notice)
                        .font(.footnote.weight(.medium))
                        .foregroundColor(IntraColors.errorRed)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(IntraColors.errorTint)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                }

                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        Image("ic_app_logo_mark")
                            .resizable()
                            .frame(width: 28, height: 28)
                            .clipShape(RoundedRectangle(cornerRadius: 7))
                        Text("Авторизация")
                            .font(.headline)
                            .foregroundColor(IntraColors.textPrimary)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Логин или E-mail")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(IntraColors.textSecondary)
                        HStack {
                            Image(systemName: "person.fill")
                                .foregroundColor(IntraColors.textTertiary)
                            TextField("ivanov или ivanov@lantaservice.com", text: $login)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                        }
                        .padding(.horizontal, 12)
                        .frame(height: 46)
                        .background(IntraColors.surfaceMuted)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .overlay(RoundedRectangle(cornerRadius: 14).stroke(IntraColors.subtleBorder))
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Пароль")
                            .font(.caption.weight(.semibold))
                            .foregroundColor(IntraColors.textSecondary)
                        HStack {
                            Image(systemName: "lock.fill")
                                .foregroundColor(IntraColors.textTertiary)
                            if showPassword {
                                TextField("Введите пароль", text: $password)
                            } else {
                                SecureField("Введите пароль", text: $password)
                            }
                            Button {
                                showPassword.toggle()
                            } label: {
                                Image(systemName: showPassword ? "eye.slash" : "eye")
                                    .foregroundColor(IntraColors.textSecondary)
                            }
                        }
                        .padding(.horizontal, 12)
                        .frame(height: 46)
                        .background(IntraColors.surfaceMuted)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                        .overlay(RoundedRectangle(cornerRadius: 14).stroke(IntraColors.subtleBorder))
                    }

                    Toggle("Запомнить меня", isOn: $rememberMe)
                        .tint(IntraColors.brandPrimary)
                        .font(.subheadline.weight(.medium))

                    if locationService.accessStatus != .ready {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(locationService.accessStatus == .serviceDisabled
                                 ? "Геолокация на телефоне отключена"
                                 : "Требуется доступ к геолокации")
                                .font(.subheadline.weight(.bold))
                            Text("Авторизация заблокирована до включения геолокации.")
                                .font(.caption)
                            Button {
                                if locationService.accessStatus == .notDetermined {
                                    locationService.requestAuthorization()
                                } else if let url = URL(string: UIApplication.openSettingsURLString) {
                                    UIApplication.shared.open(url)
                                }
                            } label: {
                                Text(locationService.accessStatus == .notDetermined ? "Разрешить геолокацию" : "Открыть настройки")
                                    .font(.caption.weight(.semibold))
                            }
                            .buttonStyle(.borderedProminent)
                            .tint(IntraColors.warningAmber)
                        }
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(IntraColors.warningTint)
                        .clipShape(RoundedRectangle(cornerRadius: 14))
                    }

                    if let errorMessage {
                        VStack(alignment: .leading, spacing: 8) {
                            Text(errorMessage)
                                .font(.footnote.weight(.medium))
                                .foregroundColor(IntraColors.errorRed)
                            if showVpnHint {
                                HStack(spacing: 8) {
                                    Button("Скопировать домен") {
                                        UIPasteboard.general.string = IntraConfig.serverDisplayHost
                                    }
                                    .font(.caption.bold())
                                    .buttonStyle(.bordered)
                                    Button("Настройки iPhone") {
                                        if let url = URL(string: UIApplication.openSettingsURLString) {
                                            UIApplication.shared.open(url)
                                        }
                                    }
                                    .font(.caption.bold())
                                    .buttonStyle(.bordered)
                                }
                            }
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(IntraColors.errorTint)
                        .clipShape(RoundedRectangle(cornerRadius: 12))
                    }

                    Button {
                        submitLogin()
                    } label: {
                        HStack {
                            if isLoading {
                                ProgressView().tint(.white)
                            }
                            Text(isLoading ? "Подключение..." : "Войти")
                                .font(.headline)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 50)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(IntraColors.brandPrimary)
                    .disabled(locationService.accessStatus != .ready || isLoading)
                }
                .intraCard(cornerRadius: 24)

                HStack(spacing: 8) {
                    IntraPill(text: IntraConfig.serverDisplayHost, fg: IntraColors.textSecondary, bg: IntraColors.surfaceWhite)
                    IntraPill(text: "Версия \(IntraConfig.appVersion)", fg: IntraColors.textSecondary, bg: IntraColors.surfaceWhite)
                }
            }
            .padding(16)
        }
        .background(IntraColors.backgroundIce.ignoresSafeArea())
        .scrollDismissesKeyboard(.interactively)
        .onAppear {
            locationService.refreshAccessStatus()
            if let creds = KeychainStorage.loadRememberedCreds(), creds.rememberMe {
                login = creds.login
                password = creds.password
                rememberMe = true
            }
        }
    }

    private func submitLogin() {
        isLoading = true
        errorMessage = nil
        showVpnHint = false
        Task {
            do {
                _ = try await repository.login(rawLogin: login, password: password, rememberMe: rememberMe)
                await MainActor.run { isLoading = false }
            } catch {
                await MainActor.run {
                    isLoading = false
                    errorMessage = error.localizedDescription
                    showVpnHint = (error as? IntraApiError)?.isVpnBlocked == true
                }
            }
        }
    }
}
