import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

// MARK: - Errors

enum ClawbotError: LocalizedError {
    case userNotLoggedIn
    case notConnected
    case notPaired
    case timeout
    case invalidResponse
    case messageFailed(String)
    case unknown

    var errorDescription: String? {
        switch self {
        case .userNotLoggedIn:
            return "User not logged in"
        case .notConnected:
            return "Not connected to channel server"
        case .notPaired:
            return "Not paired with any device"
        case .timeout:
            return "Request timed out"
        case .invalidResponse:
            return "Invalid response from server"
        case .messageFailed(let message):
            return message
        case .unknown:
            return "Unknown error"
        }
    }
}

// MARK: - Study Room API Response Models

/// 学习房间响应
struct StudyRoomResponse: Codable {
    let success: Bool
    let room: StudyRoomState?
    let error: String?
}

/// 学习房间列表响应
struct StudyRoomListResponse: Codable {
    let success: Bool
    let rooms: [StudyRoomState]?
}

/// Room access is scoped to the same paired conversation as uploads and history.
struct ClawbotRoomAPI {
    let baseURL: String
    let conversationID: String
    let clientToken: String
    let userID: String
    let session: URLSession

    func request(code: String? = nil, action: String? = nil, body: [String: Any]? = nil) throws -> URLRequest {
        guard !conversationID.isEmpty, !clientToken.isEmpty else { throw ClawbotError.notPaired }
        var path = baseURL.hasSuffix("/") ? String(baseURL.dropLast()) : baseURL
        path += "/api/study-rooms"
        if let code {
            guard let normalized = StudyRoomCode.normalized(code) else { throw ClawbotError.invalidResponse }
            path += "/" + normalized
        }
        if let action { path += "/" + action }
        guard let url = URL(string: path) else { throw ClawbotError.invalidResponse }
        var request = URLRequest(url: url)
        request.setValue(conversationID, forHTTPHeaderField: "X-Trix-Conversation-Id")
        request.setValue(clientToken, forHTTPHeaderField: "X-Trix-Client-Token")
        if var body {
            body["userId"] = userID
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        return request
    }

    private func perform<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        let (data, response) = try await session.data(for: request)
        guard let http = response as? HTTPURLResponse else { throw ClawbotError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            let details = try? JSONDecoder().decode([String: String].self, from: data)
            if let reason = details?["error"], ["Room is full", "Only host can perform this action"].contains(reason) {
                throw ClawbotError.messageFailed(reason)
            }
            throw ClawbotError.messageFailed("HTTP \(http.statusCode)")
        }
        return try JSONDecoder().decode(Response.self, from: data)
    }

    func list() async throws -> [StudyRoomState] {
        let response: StudyRoomListResponse = try await perform(request())
        guard response.success, let rooms = response.rooms else { throw ClawbotError.invalidResponse }
        return rooms
    }

    func fetch(_ code: String) async throws -> StudyRoomState {
        try await room(request(code: code), expected: code)
    }

    func enter(code: String?, displayName: String, avatarUrl: String?, maxMembers: Int?) async throws -> StudyRoomState {
        var body: [String: Any] = ["displayName": displayName]
        if let avatarUrl { body["avatarUrl"] = avatarUrl }
        if let maxMembers { body["maxMembers"] = maxMembers }
        return try await room(request(code: code, action: code == nil ? nil : "join", body: body), expected: code)
    }

    func leave(_ code: String) async throws {
        let result: StudyRoomResponse = try await perform(request(code: code, action: "leave", body: [:]))
        guard result.success else { throw ClawbotError.invalidResponse }
    }

    func act(_ code: String, action: StudyRoomHostAction, durationMinutes: Int?) async throws -> StudyRoomState {
        var body: [String: Any] = ["action": action.rawValue]
        if action == .startFocus, let durationMinutes { body["durationMinutes"] = durationMinutes }
        return try await room(request(code: code, action: "action", body: body), expected: code)
    }

    private func room(_ request: URLRequest, expected: String?) async throws -> StudyRoomState {
        let response: StudyRoomResponse = try await perform(request)
        guard response.success, let room = response.room,
              expected == nil || room.roomCode == expected.flatMap(StudyRoomCode.normalized) else {
            throw ClawbotError.invalidResponse
        }
        return room
    }
}

/// The plugin broadcasts room events to all clients. A successful HTTP response
/// selects a room. Events can advance that selection but cannot make a new one.
struct ClawbotRoomSession {
    private(set) var current: StudyRoomState?
    private(set) var revision = UUID()
    private var joining = false
    private var expectedCode: String?
    private var buffered: [String: StudyRoomStateEvent] = [:]

    mutating func beginEntry(code: String?) -> UUID {
        revision = UUID()
        expectedCode = code
        joining = true
        buffered.removeAll()
        return revision
    }

    mutating func cancelEntry(_ ticket: UUID) {
        guard ticket == revision else { return }
        joining = false
        expectedCode = nil
        buffered.removeAll()
    }

    mutating func completeEntry(_ ticket: UUID, room: StudyRoomState, userID: String) throws -> StudyRoomState {
        guard joining, revision == ticket else { throw CancellationError() }
        defer { cancelEntry(ticket) }
        guard expectedCode == nil || room.roomCode == expectedCode,
              room.members.contains(where: { $0.userId == userID }) else { throw ClawbotError.invalidResponse }
        if current?.roomCode != room.roomCode || (current?.version ?? -1) < room.version {
            current = room
        }
        if let event = buffered[room.roomCode] {
            apply(event, userID: userID)
        }
        guard let current else { throw ClawbotError.notConnected }
        return current
    }

    mutating func leave(_ code: String, ticket: UUID) {
        guard ticket == revision, current?.roomCode == code else { return }
        self = Self()
    }

    mutating func completeAction(_ room: StudyRoomState, ticket: UUID, userID: String) throws -> StudyRoomState {
        guard ticket == revision, let selected = current, room.roomCode == selected.roomCode,
              room.members.contains(where: { $0.userId == userID }) else { throw CancellationError() }
        if room.version <= selected.version { return selected }
        current = room
        return room
    }

    @discardableResult
    mutating func receive(_ event: StudyRoomStateEvent, userID: String) -> Bool {
        if joining && (expectedCode == event.roomCode ||
            (expectedCode == nil && (event.room?.hostUserId == userID || buffered[event.roomCode] != nil))) {
            let previous = buffered[event.roomCode]
            if Self.isNewer(event, than: previous) {
                buffered[event.roomCode] = event
            }
        }
        return apply(event, userID: userID)
    }

    private static func isNewer(_ event: StudyRoomStateEvent, than previous: StudyRoomStateEvent?) -> Bool {
        guard let previous else { return true }
        if let room = event.room, let old = previous.room { return room.version > old.version }
        return event.serverTs > previous.serverTs || (event.serverTs == previous.serverTs && event.reason == "deleted")
    }

    @discardableResult
    private mutating func apply(_ event: StudyRoomStateEvent, userID: String) -> Bool {
        guard let selected = current, event.roomCode == selected.roomCode else { return false }
        if event.reason == "deleted" {
            guard event.serverTs >= selected.updatedAt else { return false }
            current = nil
        } else {
            guard let room = event.room, room.roomCode == selected.roomCode, room.version > selected.version else { return false }
            current = room.members.contains { $0.userId == userID } ? room : nil
        }
        return true
    }
}
