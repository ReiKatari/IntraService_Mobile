import CoreLocation
import Foundation

enum LocationAccessStatus: Equatable {
    case ready
    case permissionDenied
    case serviceDisabled
    case notDetermined
}

@MainActor
final class LocationService: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published private(set) var accessStatus: LocationAccessStatus = .notDetermined
    @Published private(set) var latestSnapshot: GeoAddressSnapshot?
    @Published private(set) var isUpdating: Bool = false
    @Published private(set) var lastError: String?

    private let manager = CLLocationManager()
    private var locationContinuations: [CheckedContinuation<CLLocation, Error>] = []
    private let geocoder = CLGeocoder()

    override init() {
        super.init()
        manager.delegate = self
        manager.desiredAccuracy = kCLLocationAccuracyBest
        latestSnapshot = OfflineStore.shared.loadLastGoodGeo()
        refreshAccessStatus()
    }

    func refreshAccessStatus() {
        let servicesOn = CLLocationManager.locationServicesEnabled()
        if !servicesOn {
            accessStatus = .serviceDisabled
            return
        }
        switch manager.authorizationStatus {
        case .authorizedAlways, .authorizedWhenInUse:
            accessStatus = .ready
        case .denied, .restricted:
            accessStatus = .permissionDenied
        case .notDetermined:
            accessStatus = .notDetermined
        @unknown default:
            accessStatus = .notDetermined
        }
    }

    func requestAuthorization() {
        manager.requestWhenInUseAuthorization()
    }

    func captureFreshSnapshot() async -> GeoAddressSnapshot? {
        refreshAccessStatus()
        if accessStatus == .notDetermined {
            requestAuthorization()
            return latestSnapshot
        }
        guard accessStatus == .ready else {
            lastError = accessStatus == .serviceDisabled
                ? "Геолокация на телефоне отключена"
                : "Доступ к геолокации запрещён"
            return latestSnapshot
        }

        isUpdating = true
        lastError = nil
        defer { isUpdating = false }

        do {
            let loc = try await requestSingleLocation()
            let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
            var jammerSuspected = false
            var warningNote: String? = nil

            if let prev = OfflineStore.shared.loadLastGoodGeo(), nowMs > prev.capturedAtEpochMs {
                let prevLoc = CLLocation(latitude: prev.latitude, longitude: prev.longitude)
                let distMeters = loc.distance(from: prevLoc)
                let dtHours = Double(nowMs - prev.capturedAtEpochMs) / 3_600_000.0
                if dtHours > 0.0005 && dtHours < 0.25 && (distMeters / 1000.0) / dtHours > 300.0 && loc.horizontalAccuracy > 150 {
                    jammerSuspected = true
                    warningNote = "Зафиксирован резкий скачок координат (возможны помехи GPS)"
                }
            }

            let sourceLabel = loc.horizontalAccuracy <= 35
                ? "GPS / Комплексная геолокация"
                : "Wi-Fi / сотовая триангуляция"

            var snapshot = GeoAddressSnapshot(
                latitude: loc.coordinate.latitude,
                longitude: loc.coordinate.longitude,
                accuracyMeters: max(0, loc.horizontalAccuracy),
                capturedAtEpochMs: nowMs,
                capturedAtText: IntraDomainLogic.formatLocalDateTime(Date()),
                sourceLabel: sourceLabel,
                postalCode: "",
                region: "",
                district: "",
                suburb: "",
                locality: "",
                street: "",
                houseNumber: "",
                fullAddress: "",
                addressResolved: false,
                jammerSuspected: jammerSuspected,
                warningNote: warningNote,
                placeName: "",
                altitudeMeters: loc.verticalAccuracy >= 0 ? loc.altitude : nil,
                providerCount: loc.horizontalAccuracy <= 35 ? 2 : 1,
                geocoderProvider: "",
                entrance: ""
            )

            snapshot = await reverseGeocode(snapshot)
            if !jammerSuspected {
                OfflineStore.shared.saveLastGoodGeo(snapshot)
            }
            latestSnapshot = snapshot
            return snapshot
        } catch {
            if let cached = OfflineStore.shared.loadLastGoodGeo() {
                var fallback = cached
                fallback.sourceLabel = "Последняя точка до входа на объект"
                fallback.jammerSuspected = true
                fallback.warningNote = "Свежие координаты недоступны - использована сохранённая точка"
                latestSnapshot = fallback
                return fallback
            }
            lastError = error.localizedDescription
            return nil
        }
    }

    private func requestSingleLocation() async throws -> CLLocation {
        try await withCheckedThrowingContinuation { cont in
            locationContinuations.append(cont)
            manager.requestLocation()
        }
    }

    func reverseGeocode(_ input: GeoAddressSnapshot) async -> GeoAddressSnapshot {
        var snap = input
        let clLoc = CLLocation(latitude: snap.latitude, longitude: snap.longitude)
        let placemarks = try? await geocoder.reverseGeocodeLocation(clLoc, preferredLocale: Locale(identifier: "ru_RU"))
        if let pm = placemarks?.first {
            snap.postalCode = pm.postalCode ?? ""
            snap.region = pm.administrativeArea ?? ""
            snap.district = pm.subAdministrativeArea ?? ""
            snap.locality = pm.locality ?? ""
            snap.suburb = pm.subLocality ?? ""
            snap.street = pm.thoroughfare ?? ""
            snap.houseNumber = pm.subThoroughfare ?? ""
            snap.placeName = pm.name ?? ""
            let parts = [snap.postalCode, snap.region, snap.district, snap.locality, snap.street, snap.houseNumber]
                .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if !parts.isEmpty {
                snap.fullAddress = parts.joined(separator: ", ")
                snap.addressResolved = true
                snap.geocoderProvider = "Apple CLGeocoder"
            }
        }

        // Enrich entrance and missing house number from Overpass / Nominatim if online
        if let osm = await queryOverpassBuilding(lat: snap.latitude, lon: snap.longitude) {
            if snap.houseNumber.isEmpty, let h = osm.houseNumber { snap.houseNumber = h }
            if snap.street.isEmpty, let s = osm.street { snap.street = s }
            if let ent = osm.entrance, !ent.isEmpty { snap.entrance = ent }
            let rebuilt = [snap.postalCode, snap.region, snap.district, snap.locality, snap.street, snap.houseNumber]
                .filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                .joined(separator: ", ")
            if !rebuilt.isEmpty {
                snap.fullAddress = rebuilt
                snap.addressResolved = true
            }
            if !snap.geocoderProvider.isEmpty {
                snap.geocoderProvider += " + Overpass"
            } else {
                snap.geocoderProvider = "Overpass OSM"
            }
        }
        return snap
    }

    private func queryOverpassBuilding(lat: Double, lon: Double) async -> (houseNumber: String?, street: String?, entrance: String?)? {
        guard let url = URL(string: "https://overpass-api.de/api/interpreter") else { return nil }
        let query = "[out:json][timeout:4];(way[\"addr:housenumber\"](around:75,\(lat),\(lon));node[\"entrance\"](around:55,\(lat),\(lon)););out tags center 5;"
        var req = URLRequest(url: url, timeoutInterval: 4.5)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded;charset=UTF-8", forHTTPHeaderField: "Content-Type")
        req.setValue("IntraServiceMobile/\(IntraConfig.appVersion)", forHTTPHeaderField: "User-Agent")
        let body = "data=" + (query.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? "")
        req.httpBody = Data(body.utf8)
        guard let (data, resp) = try? await URLSession.shared.data(for: req),
              (resp as? HTTPURLResponse)?.statusCode == 200,
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let elements = json["elements"] as? [[String: Any]] else {
            return nil
        }
        var house: String?
        var street: String?
        var entrance: String?
        for el in elements {
            let tags = el["tags"] as? [String: Any] ?? [:]
            if house == nil, let h = tags["addr:housenumber"] as? String { house = h }
            if street == nil, let s = tags["addr:street"] as? String { street = s }
            if entrance == nil {
                if let ref = tags["ref"] as? String { entrance = ref }
                else if let ent = tags["entrance"] as? String, ent != "yes" { entrance = ent }
            }
        }
        return (house, street, entrance)
    }

    // MARK: - CLLocationManagerDelegate

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in
            refreshAccessStatus()
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let latest = locations.last else { return }
        Task { @MainActor in
            let pending = locationContinuations
            locationContinuations.removeAll()
            pending.forEach { $0.resume(returning: latest) }
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        Task { @MainActor in
            let pending = locationContinuations
            locationContinuations.removeAll()
            pending.forEach { $0.resume(throwing: error) }
        }
    }
}
