import BackgroundTasks
import SwiftUI

@main
struct IntraServiceMobileApp: App {
    @StateObject private var repository = IntraRepository()
    @StateObject private var locationService = LocationService()
    @StateObject private var notificationManager = NotificationManager.shared
    @Environment(\.scenePhase) private var scenePhase

    static let bgRefreshTaskId = "com.lantaservice.intra.refresh"

    init() {
        BGTaskScheduler.shared.register(forTaskWithIdentifier: Self.bgRefreshTaskId, using: nil) { task in
            guard let refreshTask = task as? BGAppRefreshTask else {
                task.setTaskCompleted(success: false)
                return
            }
            Self.scheduleBackgroundRefresh()
            let work = Task {
                let ok = await IntraRepository.activeShared?.refreshForBackgroundAppRefresh() ?? false
                refreshTask.setTaskCompleted(success: ok)
            }
            refreshTask.expirationHandler = {
                work.cancel()
            }
        }
    }

    var body: some Scene {
        WindowGroup {
            Group {
                if repository.currentSession != nil && locationService.accessStatus == .ready {
                    TaskListView(repository: repository, locationService: locationService)
                } else {
                    LoginView(repository: repository, locationService: locationService)
                }
            }
            .task {
                await notificationManager.requestAuthorizationOnFirstLaunch()
            }
            .onChange(of: locationService.accessStatus) { status in
                if status != .ready && status != .notDetermined && repository.currentSession != nil {
                    repository.forceLogout(reason: "Геолокация отключена - работа заблокирована до включения GPS.")
                }
            }
            .onChange(of: scenePhase) { phase in
                if phase == .active {
                    locationService.refreshAccessStatus()
                    Task {
                        await notificationManager.refreshAuthorizationStatus()
                        if let uid = repository.currentSession?.userId,
                           notificationManager.isAuthorized,
                           !repository.tickets.isEmpty {
                            await notificationManager.processTicketsAndSchedule(userId: uid, tickets: repository.tickets)
                        }
                    }
                } else if phase == .background {
                    Self.scheduleBackgroundRefresh()
                }
            }
        }
    }

    private static func scheduleBackgroundRefresh() {
        let req = BGAppRefreshTaskRequest(identifier: bgRefreshTaskId)
        req.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        try? BGTaskScheduler.shared.submit(req)
    }
}
