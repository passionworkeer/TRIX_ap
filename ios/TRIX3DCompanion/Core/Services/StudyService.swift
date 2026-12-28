//
//  StudyService.swift
//  TRIX3DCompanion
//
//  Study service for managing study sessions, rooms, and real-time collaboration
//

import Foundation
import Combine

// MARK: - API Endpoints Access
// Note: APIEndpoints is accessed through the APIClient

// MARK: - Study Error

/// Study service error types
enum StudyError: Error, LocalizedError, Equatable {
    case notAuthenticated
    case roomNotFound
    case roomFull
    case roomBusy
    case roomAlreadyActive
    case invalidRoomState
    case notRoomHost
    case noActiveSession
    case sessionAlreadyActive
    case networkError(underlying: Error)
    case webSocketNotConnected
    case invalidRoomCode
    case syncFailed
    case unknown(underlying: Error?)

    var errorDescription: String? {
        switch self {
        case .notAuthenticated:
            return "You must be logged in to access study features"
        case .roomNotFound:
            return "study.room.error.not.found".localized
        case .roomFull:
            return "study.room.error.full".localized
        case .roomBusy:
            return "study.room.error.busy".localized
        case .roomAlreadyActive:
            return "study.room.error.leave.first".localized
        case .invalidRoomState:
            return "study.room.error.invalid.state".localized
        case .notRoomHost:
            return "Only the room host can perform this action"
        case .noActiveSession:
            return "No active study session"
        case .sessionAlreadyActive:
            return "A study session is already in progress"
        case .networkError(let error):
            return "Network error: \(error.localizedDescription)"
        case .webSocketNotConnected:
            return "WebSocket connection not established"
        case .invalidRoomCode:
            return "study.room.error.invalid.code".localized
        case .syncFailed:
            return "Failed to sync offline sessions"
        case .unknown(let error):
            return error?.localizedDescription ?? "An unknown error occurred"
        }
    }

    // Custom Equatable implementation
    static func == (lhs: StudyError, rhs: StudyError) -> Bool {
        switch (lhs, rhs) {
        case (.notAuthenticated, .notAuthenticated),
             (.roomNotFound, .roomNotFound),
             (.roomFull, .roomFull),
             (.roomBusy, .roomBusy),
             (.roomAlreadyActive, .roomAlreadyActive),
             (.invalidRoomState, .invalidRoomState),
             (.notRoomHost, .notRoomHost),
             (.noActiveSession, .noActiveSession),
             (.sessionAlreadyActive, .sessionAlreadyActive),
             (.webSocketNotConnected, .webSocketNotConnected),
             (.invalidRoomCode, .invalidRoomCode),
             (.syncFailed, .syncFailed):
            return true
        case (.networkError(let lhsError), .networkError(let rhsError)):
            return lhsError.localizedDescription == rhsError.localizedDescription
        case (.unknown(let lhsError), .unknown(let rhsError)):
            return lhsError?.localizedDescription == rhsError?.localizedDescription
        default:
            return false
        }
    }
}

// MARK: - Study Supabase Protocol

/// Protocol for Supabase study session operations — enables test mocking
protocol StudySupabaseProtocol: AnyObject {
    func createStudySession(subject: String) async throws -> String
    func updateStudySession(sessionId: String, duration: Int) async throws
}

// MARK: - Study Result

/// Result type for study operations
typealias StudyResult<T> = Result<T, StudyError>

// MARK: - Study Service Protocol

/// Protocol defining study service interface
@MainActor
protocol StudyServiceProtocol {
    var studyRooms: [StudyRoom] { get }
    var currentSession: StudySession? { get }
    var isActiveSession: Bool { get }
    var currentFocusTime: TimeInterval { get }
    var sessionState: TimerState { get }
    var isWebSocketConnected: Bool { get }
    var currentRoomState: StudyRoomState? { get }

    func fetchStudyRooms() async -> StudyResult<[StudyRoom]>
    func createStudyRoom(name: String, maxMembers: Int) async -> StudyResult<StudyRoom>
    func joinStudyRoom(roomCode: String) async -> StudyResult<StudyRoomState>
    func leaveStudyRoom() async -> StudyResult<Void>
    func joinRoom(_ roomCode: String) async -> StudyResult<StudyRoomState>
    func leaveRoom(_ roomCode: String) async -> StudyResult<Void>
    func startStudySession(roomCode: String) async -> StudyResult<StudySession>
    func startFocusSession(roomCode: String) async -> StudyResult<StudySession>
    func endStudySession() async -> StudyResult<StudySession>
    func endSession(roomCode: String) async -> StudyResult<StudySession>
    func pauseSession(roomCode: String) async throws
    func resumeSession(roomCode: String) async throws
    func fetchStudyStats() async -> StudyResult<StudyStats>
    func getStudyStats() async -> StudyResult<StudyStats>
    func getWeeklyStudyData() async -> StudyResult<[DailyStudyData]>
    func syncOfflineSessions() async -> StudyResult<Int>
}

// MARK: - Study Service

/// Main study service handling study sessions, rooms, and real-time collaboration
@MainActor
final class StudyService: ObservableObject, StudyServiceProtocol {

    // MARK: - Singleton

    static let shared = StudyService()

    // MARK: - Published Properties

    /// List of available study rooms
    @Published private(set) var studyRooms: [StudyRoom] = []

    /// Currently active study session
    @Published private(set) var currentSession: StudySession?

    /// Whether a session is currently active
    @Published private(set) var isActiveSession: Bool = false

    /// Current focus time in seconds
    @Published private(set) var currentFocusTime: TimeInterval = 0

    /// Current timer state
    @Published private(set) var sessionState: TimerState = .idle

    /// WebSocket connection status for study features
    @Published private(set) var isWebSocketConnected: Bool = false

    /// Current study room state (if in a room)
    @Published private(set) var currentRoomState: StudyRoomState?

    /// Last study error if any
    @Published private(set) var lastError: StudyError?

    /// Whether currently loading rooms
    @Published private(set) var isLoadingRooms: Bool = false

    /// Whether currently syncing offline sessions
    @Published private(set) var isSyncing: Bool = false

    /// Number of pending offline sessions
    @Published private(set) var pendingOfflineSessions: Int = 0

    // MARK: - Dependencies

    private let apiClient: any APIClientProtocol
    private let clawbotChannelService: any ClawbotChannelServiceProtocol
    private let authService: any AuthServiceProtocol
    private let studySupabase: StudySupabaseProtocol

    // MARK: - Private Properties

    /// Timer for tracking study session duration
    private var sessionTimer: Timer?

    /// Timer start date for accurate time tracking
    private var sessionStartDate: Date?

    private var currentRoomCode: String? { currentRoomState?.roomCode }
    private var roomOwnerId: String?
    private var roomRevision = UUID()
    private var changingRoom = false
    private var changingSession = false
    private var sessionRoomCode: String?
    private var signedInUserId: String? {
        authService.isLoggedIn ? authService.currentUser?.id : nil
    }

    /// Offline session storage key
    private let offlineSessionsKey = "study_offline_sessions"

    /// Cancellables for Combine subscriptions
    private var cancellables = Set<AnyCancellable>()

    /// UserDefaults for offline storage
    private let defaults = UserDefaults.standard

    // MARK: - Initialization

    /// Initialize with dependencies
    /// - Parameters:
    ///   - apiClient: API client instance (defaults to shared)
    ///   - clawbotChannelService: Clawbot Channel service (uses Socket.IO)
    ///   - authService: Auth service instance (defaults to shared)
    ///   - studySupabase: Supabase study operations (defaults to shared)
    init(
        apiClient: (any APIClientProtocol)? = nil,
        clawbotChannelService: (any ClawbotChannelServiceProtocol)? = nil,
        authService: (any AuthServiceProtocol)? = nil,
        studySupabase: StudySupabaseProtocol? = nil
    ) {
        self.apiClient = apiClient ?? APIClient.shared
        self.clawbotChannelService = clawbotChannelService ?? ClawbotChannelService.shared
        self.authService = authService ?? AuthService.shared
        self.studySupabase = studySupabase ?? SupabaseService.shared

        loadPendingOfflineSessions()
        self.clawbotChannelService.studyRoomStatePublisher
            .dropFirst()
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in self?.receiveRoomChange(state) }
            .store(in: &cancellables)
        if let auth = self.authService as? AuthService {
            auth.$currentUser
                .map { $0?.id }
                .removeDuplicates()
                .dropFirst()
                .sink { [weak self] _ in
                    self?.clearRoom()
                    self?.studyRooms = []
                    self?.resetSession()
                }
                .store(in: &cancellables)
        }
    }

    deinit {
        sessionTimer?.invalidate()
        sessionTimer = nil
    }

    // MARK: - Public Methods - Study Rooms

    private func fail<T>(_ error: StudyError) -> StudyResult<T> {
        lastError = error
        return .failure(error)
    }

    private func clearRoom() {
        roomRevision = UUID()
        roomOwnerId = nil
        currentRoomState = nil
    }

    private func receiveRoomChange(_ state: StudyRoomState?) {
        guard let active = currentRoomState else { return }
        guard let state, let userId = signedInUserId, roomOwnerId == userId else {
            clearRoom()
            return
        }
        guard state.roomCode == active.roomCode, state.version >= active.version,
              state.version != active.version || state.updatedAt >= active.updatedAt else { return }
        guard state.members.contains(where: { $0.userId == userId }) else {
            clearRoom()
            return
        }
        currentRoomState = state
    }

    /// A list must never implicitly join the viewer to any of the returned rooms.
    func fetchStudyRooms() async -> StudyResult<[StudyRoom]> {
        guard let userId = signedInUserId else { return fail(.notAuthenticated) }
        isLoadingRooms = true
        lastError = nil
        defer { isLoadingRooms = false }
        do {
            let states = try await clawbotChannelService.listStudyRooms()
            guard userId == signedInUserId else { return .failure(.notAuthenticated) }
            let rooms = states.map(convertRoomStateToRoom)
            studyRooms = rooms
            return .success(rooms)
        } catch {
            return fail(mapClawbotError(error))
        }
    }

    func createStudyRoom(name: String, maxMembers: Int = 4) async -> StudyResult<StudyRoom> {
        // The native protocol accepts a capacity and creator, but has no room title.
        let result = await enterRoom(code: nil, maxMembers: maxMembers)
        return result.map(convertRoomStateToRoom)
    }

    func joinStudyRoom(roomCode: String) async -> StudyResult<StudyRoomState> {
        guard authService.isLoggedIn else { return fail(.notAuthenticated) }
        guard let code = StudyRoomCode.normalized(roomCode) else { return fail(.invalidRoomCode) }
        return await enterRoom(code: code, maxMembers: nil)
    }

    private func enterRoom(code: String?, maxMembers: Int?) async -> StudyResult<StudyRoomState> {
        guard let user = authService.currentUser, user.id == signedInUserId else { return fail(.notAuthenticated) }
        guard !changingRoom else { return fail(.roomBusy) }
        if let currentRoomCode {
            guard code == currentRoomCode else { return fail(.roomAlreadyActive) }
            return await refreshRoomState()
        }

        changingRoom = true
        lastError = nil
        defer { changingRoom = false }
        let revision = roomRevision
        let displayName = user.displayName ?? user.username ?? "User"
        do {
            let room: StudyRoomState
            if let code {
                room = try await clawbotChannelService.joinStudyRoom(
                    roomCode: code, displayName: displayName, avatarUrl: user.avatarUrl
                )
            } else {
                room = try await clawbotChannelService.createStudyRoom(
                    displayName: displayName, avatarUrl: user.avatarUrl, maxMembers: maxMembers
                )
            }
            guard signedInUserId == user.id, revision == roomRevision else { return .failure(.notAuthenticated) }
            guard let returned = StudyRoomCode.normalized(room.roomCode),
                  returned == room.roomCode, code.map({ $0 == returned }) ?? (room.hostUserId == user.id),
                  room.members.contains(where: { $0.userId == user.id }) else {
                return fail(.invalidRoomState)
            }
            roomRevision = UUID()
            roomOwnerId = user.id
            currentRoomState = room
            return .success(room)
        } catch {
            return fail(mapClawbotError(error))
        }
    }

    func leaveStudyRoom() async -> StudyResult<Void> {
        guard let userId = signedInUserId, roomOwnerId == userId else { return fail(.notAuthenticated) }
        guard let code = currentRoomCode else { return fail(.roomNotFound) }
        guard !changingRoom, !changingSession else { return fail(.roomBusy) }
        changingRoom = true
        defer { changingRoom = false }
        lastError = nil
        let revision = roomRevision
        if isActiveSession, sessionRoomCode == code, case .failure(let error) = await endStudySession() {
            return fail(error)
        }
        guard signedInUserId == userId, revision == roomRevision else { return .failure(.invalidRoomState) }
        do {
            try await clawbotChannelService.leaveStudyRoom(roomCode: code)
            if revision == roomRevision { clearRoom() }
            return .success(())
        } catch {
            // A failed leave remains retryable. A matching deletion event can
            // independently close the room while the HTTP request is in flight.
            return fail(mapClawbotError(error))
        }
    }

    /// Reconnection is a read. A repeated POST /join changes version and resets member status.
    func refreshRoomState() async -> StudyResult<StudyRoomState> {
        guard let code = currentRoomCode else { return .failure(.roomNotFound) }
        guard let userId = signedInUserId, roomOwnerId == userId else { return fail(.notAuthenticated) }
        let revision = roomRevision
        do {
            let room = try await clawbotChannelService.getStudyRoom(roomCode: code)
            guard signedInUserId == userId, revision == roomRevision, room.roomCode == code else {
                return .failure(.invalidRoomState)
            }
            receiveRoomChange(room)
            guard let currentRoomState else { return .failure(.roomNotFound) }
            return .success(currentRoomState)
        } catch {
            guard revision == roomRevision else { return .failure(.roomNotFound) }
            let failure = mapClawbotError(error)
            if failure == .roomNotFound { clearRoom() }
            return fail(failure)
        }
    }

    private func sendHostAction(_ action: StudyRoomHostAction, code: String, minutes: Int? = nil) async throws {
        guard code == currentRoomCode, let userId = signedInUserId,
              userId == roomOwnerId, isRoomHost else { throw StudyError.notRoomHost }
        let revision = roomRevision
        do {
            let state = try await clawbotChannelService.hostActionStudyRoom(
                roomCode: code, action: action, durationMinutes: minutes
            )
            guard state.roomCode == code, revision == roomRevision, userId == signedInUserId else {
                throw StudyError.invalidRoomState
            }
            receiveRoomChange(state)
            guard currentRoomState != nil else { throw StudyError.roomNotFound }
        } catch {
            throw mapClawbotError(error)
        }
    }

    // MARK: - Public Methods - Study Sessions

    /// The room can already be running after a restart, without a local
    /// personal history row. Its host must still be able to pause or end it.
    func performRoomAction(_ action: StudyRoomHostAction, code: String, minutes: Int) async throws {
        guard isRoomHost, currentRoomCode == code else { throw StudyError.notRoomHost }
        guard !changingSession, !changingRoom else { throw StudyError.roomBusy }
        switch action {
        case .startFocus:
            if isActiveSession, sessionRoomCode == code, sessionState == .paused {
                try await resumeSession(roomCode: code, minutes: minutes)
            } else {
                _ = try await startStudySession(roomCode: code, minutes: minutes).get()
            }
        case .pause, .end:
            if isActiveSession, sessionRoomCode == code {
                if action == .pause {
                    try await pauseSession(roomCode: code)
                } else {
                    _ = try await endStudySession().get()
                }
            } else {
                changingSession = true
                defer { changingSession = false }
                try await sendHostAction(action, code: code)
            }
        }
    }

    func startStudySession(roomCode: String) async -> StudyResult<StudySession> {
        await startStudySession(roomCode: roomCode, minutes: nil)
    }

    private func startStudySession(roomCode: String, minutes: Int?) async -> StudyResult<StudySession> {
        guard let userId = signedInUserId else { return fail(.notAuthenticated) }
        guard !changingSession, !changingRoom else { return fail(.roomBusy) }
        guard !isActiveSession else { return fail(.sessionAlreadyActive) }
        guard roomCode.isEmpty || currentRoomCode == roomCode else { return fail(.roomNotFound) }
        changingSession = true
        defer { changingSession = false }
        lastError = nil
        let revision = roomRevision
        do {
            if !roomCode.isEmpty, isRoomHost {
                try await sendHostAction(.startFocus, code: roomCode, minutes: minutes)
            }
            let sessionId = try await studySupabase.createStudySession(subject: "自习")
            guard signedInUserId == userId, revision == roomRevision else { return .failure(.invalidRoomState) }
            let start = Date()
            let session = StudySession(
                id: sessionId, userId: userId, duration: 0, startedAt: start, endedAt: nil,
                earnedPoints: nil, isCompleted: false, subject: "自习", notes: nil, createdAt: start
            )
            currentSession = session
            sessionRoomCode = roomCode
            isActiveSession = true
            currentFocusTime = 0
            sessionState = .focusing
            sessionStartDate = start
            startSessionTimer()
            return .success(session)
        } catch {
            return fail(mapClawbotError(error))
        }
    }

    func endStudySession() async -> StudyResult<StudySession> {
        guard let userId = signedInUserId else { return fail(.notAuthenticated) }
        guard !changingSession else { return fail(.roomBusy) }
        guard isActiveSession, let session = currentSession,
              session.userId == userId else { return fail(.noActiveSession) }
        changingSession = true
        defer { changingSession = false }
        lastError = nil
        if let code = sessionRoomCode, code == currentRoomCode, isRoomHost {
            do {
                try await sendHostAction(.end, code: code)
            } catch {
                // Keep the clock and retry controls available when the host
                // request did not complete.
                return fail(mapClawbotError(error))
            }
        }
        updateSessionTime()
        stopSessionTimer()
        let duration = Int(currentFocusTime / 60)
        do {
            try await studySupabase.updateStudySession(sessionId: session.id, duration: duration)
            guard signedInUserId == userId else { return .failure(.notAuthenticated) }
            let completed = StudySession(
                id: session.id, userId: userId, duration: duration, startedAt: session.startedAt,
                endedAt: Date(), earnedPoints: nil, isCompleted: true, subject: session.subject,
                notes: session.notes, createdAt: session.createdAt
            )
            resetSession()
            currentSession = completed
            return .success(completed)
        } catch {
            guard signedInUserId == userId else { return .failure(.notAuthenticated) }
            saveOfflineSession(session: session, duration: duration)
            resetSession()
            return fail(mapClawbotError(error))
        }
    }

    private func resetSession() {
        stopSessionTimer()
        isActiveSession = false
        currentSession = nil
        sessionRoomCode = nil
        sessionState = .idle
        currentFocusTime = 0
        sessionStartDate = nil
    }

    // MARK: - Public Methods - Statistics

    /// Fetch study statistics
    /// - Returns: StudyResult containing study statistics
    func fetchStudyStats() async -> StudyResult<StudyStats> {
        guard authService.isLoggedIn else {
            let error = StudyError.notAuthenticated
            lastError = error
            return .failure(error)
        }

        lastError = nil

        do {
            let stats: StudyStats = try await apiClient.get(.studyStats)
            return .success(stats)

        } catch let error as NetworkError {
            let studyError = mapNetworkError(error)
            lastError = studyError
            return .failure(studyError)
        } catch {
            let studyError = StudyError.unknown(underlying: error)
            lastError = studyError
            return .failure(studyError)
        }
    }

    /// Sync offline study sessions to server
    /// - Returns: StudyResult containing the number of synced sessions
    func syncOfflineSessions() async -> StudyResult<Int> {
        guard authService.isLoggedIn else {
            let error = StudyError.notAuthenticated
            lastError = error
            return .failure(error)
        }

        let offlineSessions = getOfflineSessions()
        guard !offlineSessions.isEmpty else {
            return .success(0)
        }

        isSyncing = true
        lastError = nil

        var syncedCount = 0
        var failedSessions: [[String: Any]] = []

        for sessionData in offlineSessions {
            do {
                // Extract session data
                guard let duration = sessionData["duration"] as? Int else {
                    failedSessions.append(sessionData)
                    continue
                }

                // Create sync request
                let request = CreateStudySessionRequest(duration: duration)

                // Send to API
                let _: EmptyResponse = try await apiClient.post(
                    .studySessions,
                    body: request
                )

                syncedCount += 1

            } catch {
                // Keep failed sessions for retry
                failedSessions.append(sessionData)
            }
        }

        // Update offline storage with only failed sessions
        saveOfflineSessions(failedSessions)
        pendingOfflineSessions = failedSessions.count

        isSyncing = false

        if syncedCount > 0 {
            return .success(syncedCount)
        } else {
            let error = StudyError.syncFailed
            lastError = error
            return .failure(error)
        }
    }

    // MARK: - Public Methods - Timer Control

    private func pauseSession() {
        updateSessionTime()
        stopSessionTimer()
        sessionState = .paused
    }

    private func resumeSession(roomCode: String, minutes: Int?) async throws {
        guard !changingSession else { throw StudyError.roomBusy }
        guard isActiveSession, sessionRoomCode == roomCode, currentSession?.userId == signedInUserId,
              sessionState == .paused else { throw StudyError.noActiveSession }
        changingSession = true
        defer { changingSession = false }
        if currentRoomCode == roomCode, isRoomHost {
            try await sendHostAction(.startFocus, code: roomCode, minutes: minutes)
        }
        sessionStartDate = Date().addingTimeInterval(-currentFocusTime)
        sessionState = .focusing
        startSessionTimer()
    }

    // MARK: - Protocol Conformance Methods

    /// Join a study room (alias for joinStudyRoom)
    func joinRoom(_ roomCode: String) async -> StudyResult<StudyRoomState> {
        return await joinStudyRoom(roomCode: roomCode)
    }

    /// Leave a study room (alias for leaveStudyRoom)
    func leaveRoom(_ roomCode: String) async -> StudyResult<Void> {
        guard currentRoomCode == roomCode else { return fail(.roomNotFound) }
        return await leaveStudyRoom()
    }

    /// Start a focus session (alias for startStudySession)
    func startFocusSession(roomCode: String) async -> StudyResult<StudySession> {
        return await startStudySession(roomCode: roomCode)
    }

    /// End a session with room code (alias for endStudySession)
    func endSession(roomCode: String) async -> StudyResult<StudySession> {
        guard sessionRoomCode == roomCode else { return fail(.noActiveSession) }
        return await endStudySession()
    }

    /// Pause session with room code
    func pauseSession(roomCode: String) async throws {
        guard !changingSession else { throw StudyError.roomBusy }
        guard isActiveSession, sessionRoomCode == roomCode, currentSession?.userId == signedInUserId,
              sessionState == .focusing else { throw StudyError.noActiveSession }
        changingSession = true
        defer { changingSession = false }
        if currentRoomCode == roomCode, isRoomHost {
            try await sendHostAction(.pause, code: roomCode)
        }
        pauseSession()
    }

    /// Resume session with room code
    func resumeSession(roomCode: String) async throws {
        try await resumeSession(roomCode: roomCode, minutes: nil)
    }

    /// Get study stats (alias for fetchStudyStats)
    func getStudyStats() async -> StudyResult<StudyStats> {
        return await fetchStudyStats()
    }

    /// Get weekly study data
    func getWeeklyStudyData() async -> StudyResult<[DailyStudyData]> {
        guard authService.isLoggedIn else {
            let error = StudyError.notAuthenticated
            lastError = error
            return .failure(error)
        }

        lastError = nil
        do {
            let response: WeeklyStudyDataResponse = try await apiClient.get(.weeklyStudyData)
            return .success(response.data)
        } catch let error as NetworkError {
            let studyError = mapNetworkError(error)
            lastError = studyError
            return .failure(studyError)
        } catch {
            let studyError = StudyError.unknown(underlying: error)
            lastError = studyError
            return .failure(studyError)
        }
    }

    // MARK: - Private Methods - Timer Management

    /// Start the session timer
    private func startSessionTimer() {
        guard sessionTimer == nil else { return }

        sessionStartDate = sessionStartDate ?? Date()

        sessionTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.updateSessionTime()
            }
        }
    }

    /// Stop the session timer
    private func stopSessionTimer() {
        sessionTimer?.invalidate()
        sessionTimer = nil
    }

    /// Update the session time
    private func updateSessionTime() {
        guard isActiveSession, sessionState == .focusing, let startDate = sessionStartDate else { return }
        currentFocusTime = max(0, Date().timeIntervalSince(startDate))
    }

    // MARK: - Private Methods - Offline Storage

    /// Load pending offline sessions from storage
    private func loadPendingOfflineSessions() {
        let sessions = getOfflineSessions()
        pendingOfflineSessions = sessions.count
    }

    /// Get all offline sessions from storage
    private func getOfflineSessions() -> [[String: Any]] {
        guard let data = defaults.data(forKey: offlineSessionsKey) else {
            return []
        }

        guard let sessions = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]] else {
            return []
        }

        return sessions.compactMap { dict -> [String: Any]? in
            guard let id = dict["id"] as? String,
                  let duration = dict["duration"] as? Int else {
                return nil
            }

            var result: [String: Any] = [
                "id": id,
                "duration": duration
            ]

            if let startedAt = dict["startedAt"] as? String {
                result["startedAt"] = startedAt
            }

            return result
        }
    }

    /// Save offline sessions to storage
    private func saveOfflineSessions(_ sessions: [[String: Any]]) {
        if let data = try? JSONSerialization.data(withJSONObject: sessions) {
            defaults.set(data, forKey: offlineSessionsKey)
            pendingOfflineSessions = sessions.count
        } else {
            defaults.removeObject(forKey: offlineSessionsKey)
            pendingOfflineSessions = 0
        }
    }

    /// Save a session offline for later sync
    private func saveOfflineSession(session: StudySession, duration: Int) {
        var sessions = getOfflineSessions()
        let formatter = ISO8601DateFormatter()

        let sessionData: [String: Any] = [
            "id": session.id,
            "duration": duration,
            "startedAt": formatter.string(from: session.startedAt)
        ]

        sessions.append(sessionData)
        saveOfflineSessions(sessions)
    }

    // MARK: - Private Methods - Error Mapping

    /// Map network errors to study errors
    private func mapNetworkError(_ error: NetworkError) -> StudyError {
        switch error {
        case .noConnection, .timeout:
            return .networkError(underlying: error)
        case .unauthorized:
            return .notAuthenticated
        case .notFound:
            return .roomNotFound
        case .custom(let message):
            if message.contains("full") {
                return .roomFull
            } else if message.contains("host") {
                return .notRoomHost
            } else {
                let nsError = NSError(domain: "NetworkError", code: -1, userInfo: [NSLocalizedDescriptionKey: message])
                return .unknown(underlying: nsError)
            }
        default:
            return .unknown(underlying: error)
        }
    }

    /// Map Clawbot errors to study errors
    private func mapClawbotError(_ error: any Error) -> StudyError {
        if let studyError = error as? StudyError { return studyError }
        if let networkError = error as? NetworkError { return mapNetworkError(networkError) }
        if let clawError = error as? ClawbotError {
            switch clawError {
            case .notConnected:
                return .webSocketNotConnected
            case .notPaired, .userNotLoggedIn:
                return .notAuthenticated
            case .messageFailed(let message):
                if message == "Only host can perform this action" { return .notRoomHost }
                if message == "HTTP 404" || message.localizedCaseInsensitiveContains("not found") {
                    return .roomNotFound
                } else if message.localizedCaseInsensitiveContains("full") {
                    return .roomFull
                }
                return .unknown(underlying: error)
            case .invalidResponse:
                return .unknown(underlying: error)
            default:
                return .unknown(underlying: error)
            }
        }
        // For other errors, wrap in networkError
        return .networkError(underlying: error)
    }

    /// Convert StudyRoomState to StudyRoom
    private func convertRoomStateToRoom(_ state: StudyRoomState) -> StudyRoom {
        return StudyRoom(
            id: state.roomCode,
            roomCode: state.roomCode,
            name: "Room \(state.roomCode)", // Generate name from code
            hostUserId: state.hostUserId,
            maxMembers: state.maxMembers,
            members: state.members,
            sessionState: state.sessionState,
            createdAt: state.createdAt,
            updatedAt: state.updatedAt
        )
    }
}

// MARK: - Convenience Extensions

extension StudyService {

    /// Get formatted time string as MM:SS or HH:MM:SS when the session exceeds one hour
    var formattedFocusTime: String {
        let hours = Int(currentFocusTime) / 3600
        let minutes = Int(currentFocusTime) / 60 % 60
        let seconds = Int(currentFocusTime) % 60

        if hours > 0 {
            return String(format: "%02d:%02d:%02d", hours, minutes, seconds)
        } else {
            return String(format: "%02d:%02d", minutes, seconds)
        }
    }

    /// Get focus time in minutes
    var focusTimeInMinutes: Int {
        Int(currentFocusTime / 60)
    }

    /// Check if user is room host
    var isRoomHost: Bool {
        guard let user = authService.currentUser,
              let roomState = currentRoomState else {
            return false
        }
        return roomState.hostUserId == user.id
    }

    /// Get current room member count
    var currentRoomMemberCount: Int {
        currentRoomState?.members.count ?? 0
    }

    /// Clear error state
    func clearError() {
        lastError = nil
    }

}

// MARK: - AsyncStream Support (iOS 16+)

#if swift(>=5.9)
extension StudyService {

    /// Observe session state changes as AsyncStream
    var sessionStateStream: AsyncStream<TimerState> {
        AsyncStream { continuation in
            // Emit initial state
            continuation.yield(sessionState)

            // Observe changes
            $sessionState
                .dropFirst()
                .sink { state in
                    continuation.yield(state)
                }
                .store(in: &cancellables)

            continuation.onTermination = { _ in
                // Cleanup handled by cancellables
            }
        }
    }

    /// Observe focus time updates as AsyncStream
    var focusTimeStream: AsyncStream<TimeInterval> {
        AsyncStream { continuation in
            // Emit initial time
            continuation.yield(currentFocusTime)

            // Observe changes
            $currentFocusTime
                .dropFirst()
                .sink { time in
                    continuation.yield(time)
                }
                .store(in: &cancellables)

            continuation.onTermination = { _ in
                // Cleanup handled by cancellables
            }
        }
    }

    /// Observe room state updates as AsyncStream
    var roomStateStream: AsyncStream<StudyRoomState?> {
        AsyncStream { continuation in
            // Emit initial state
            continuation.yield(currentRoomState)

            // Observe changes
            $currentRoomState
                .dropFirst()
                .sink { state in
                    continuation.yield(state)
                }
                .store(in: &cancellables)

            continuation.onTermination = { _ in
                // Cleanup handled by cancellables
            }
        }
    }
}
#endif
