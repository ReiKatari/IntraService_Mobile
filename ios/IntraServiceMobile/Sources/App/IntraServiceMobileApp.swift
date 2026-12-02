import SwiftUI

@main
struct IntraServiceMobileApp: App {
    @StateObject private var repository = IntraRepository()
    @StateObject private var locationService = LocationService()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            Group {
                if repository.currentSession != nil && locationService.accessStatus == .ready {
                    TaskListView(repository: repository, locationService: locationService)
                } else {
                    LoginView(repository: repository, locationService: locationService)
                }
            }
            .onChange(of: locationService.accessStatus) { status in
                if status != .ready && status != .notDetermined && repository.currentSession != nil {
                    repository.forceLogout(reason: "Геолокация отключена - работа заблокирована до включения GPS.")
                }
            }
            .onChange(of: scenePhase) { phase in
                if phase == .active {
                    locationService.refreshAccessStatus()
                }
            }
        }
    }
}
