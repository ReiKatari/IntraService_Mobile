import Foundation
import UIKit
import UserNotifications

@MainActor
final class NotificationManager: NSObject, ObservableObject, UNUserNotificationCenterDelegate {
    static let shared = NotificationManager()

    @Published var authorizationStatus: UNAuthorizationStatus = .notDetermined
    @Published var pendingOpenTaskId: Int?

    var isAuthorized: Bool {
        switch authorizationStatus {
        case .authorized, .provisional, .ephemeral:
            return true
        default:
            return false
        }
    }

    private let seenPrefix = "intra_notif_seen_ids_"
    private let alertedPrefix = "intra_notif_alerted_deadlines_"

    private override init() {
        super.init()
        UNUserNotificationCenter.current().delegate = self
    }

    func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorizationStatus = settings.authorizationStatus
    }

    func requestAuthorizationOnFirstLaunch() async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        authorizationStatus = settings.authorizationStatus
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            let updated = await center.notificationSettings()
            authorizationStatus = updated.authorizationStatus
        }
    }

    func requestOrOpenSettings() async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        authorizationStatus = settings.authorizationStatus
        if settings.authorizationStatus == .notDetermined {
            _ = try? await center.requestAuthorization(options: [.alert, .sound, .badge])
            let updated = await center.notificationSettings()
            authorizationStatus = updated.authorizationStatus
        } else if !isAuthorized, let url = URL(string: UIApplication.openSettingsURLString) {
            await UIApplication.shared.open(url)
        }
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        return [.banner, .sound, .list]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        let taskId = (userInfo["taskId"] as? Int) ?? (userInfo["taskId"] as? NSNumber)?.intValue
        if let taskId {
            await MainActor.run {
                self.pendingOpenTaskId = taskId
            }
        }
    }

    func processTicketsAndSchedule(userId: Int, tickets: [TicketItem]) async {
        let center = UNUserNotificationCenter.current()
        let settings = await center.notificationSettings()
        authorizationStatus = settings.authorizationStatus
        guard isAuthorized else { return }

        let seenKey = "\(seenPrefix)\(userId)"
        let alertedKey = "\(alertedPrefix)\(userId)"

        let storedSeen = UserDefaults.standard.array(forKey: seenKey) as? [Int]
        var seenSet = Set(storedSeen ?? [])
        let isFirstSync = (storedSeen == nil)
        var alertedSet = Set(UserDefaults.standard.stringArray(forKey: alertedKey) ?? [])

        let activeTickets = tickets.filter { !$0.hasHadRepairedStatus && !$0.isClosed && !$0.isObserverTicket }

        if isFirstSync {
            for t in activeTickets {
                seenSet.insert(t.id)
            }
        } else {
            let newTickets = DeadlineUrgencyDetector.findNewTickets(previousSeenIds: seenSet, currentTickets: activeTickets)
            for t in newTickets {
                seenSet.insert(t.id)
                let content = UNMutableNotificationContent()
                content.title = "Новая заявка #\(t.id)"
                content.body = t.name
                content.sound = .default
                content.userInfo = ["taskId": t.id]
                let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 1, repeats: false)
                let req = UNNotificationRequest(identifier: "intra_new_\(userId)_\(t.id)", content: content, trigger: trigger)
                try? await center.add(req)
            }
            for t in activeTickets {
                seenSet.insert(t.id)
            }
        }

        let now = Date()
        let urgentList = DeadlineUrgencyDetector.findUrgentDeadlines(
            tickets: activeTickets,
            now: now,
            alreadyAlertedKeys: alertedSet,
            thresholdMinutes: 60
        )
        for item in urgentList {
            let t = item.ticket
            let key = DeadlineUrgencyDetector.deadlineAlertKey(t)
            alertedSet.insert(key)
            let content = UNMutableNotificationContent()
            content.title = "Истекает срок заявки #\(t.id)"
            let leftText = item.minutesLeft <= 1 ? "меньше минуты" : "\(item.minutesLeft) мин"
            content.body = "\(t.name) (осталось \(leftText), срок: \(t.deadlineText))"
            content.sound = .default
            content.userInfo = ["taskId": t.id]
            let trigger = UNTimeIntervalNotificationTrigger(timeInterval: 1, repeats: false)
            let req = UNNotificationRequest(identifier: "intra_deadline_now_\(t.id)", content: content, trigger: trigger)
            try? await center.add(req)
        }

        // Remove stale scheduled deadline notifications and schedule exact 1h-before triggers for future deadlines
        let pendingReqs = await center.pendingNotificationRequests()
        let staleIds = pendingReqs.map(\.identifier).filter { $0.hasPrefix("intra_deadline_") }
        if !staleIds.isEmpty {
            center.removePendingNotificationRequests(withIdentifiers: staleIds)
        }

        for t in activeTickets {
            guard let deadlineDate = DeadlineUrgencyDetector.parseDeadlineDate(ticket: t) else { continue }
            let alertDate = deadlineDate.addingTimeInterval(-3600)
            if alertDate > now.addingTimeInterval(5) {
                let comps = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: alertDate)
                let content = UNMutableNotificationContent()
                content.title = "До просрока заявки #\(t.id) остался 1 час"
                content.body = "\(t.name) (срок: \(t.deadlineText))"
                content.sound = .default
                content.userInfo = ["taskId": t.id]
                let trigger = UNCalendarNotificationTrigger(dateMatching: comps, repeats: false)
                let req = UNNotificationRequest(identifier: "intra_deadline_\(userId)_\(t.id)", content: content, trigger: trigger)
                try? await center.add(req)
            }
        }

        UserDefaults.standard.set(Array(seenSet.prefix(2000)), forKey: seenKey)
        UserDefaults.standard.set(Array(alertedSet.prefix(2000)), forKey: alertedKey)
    }
}
