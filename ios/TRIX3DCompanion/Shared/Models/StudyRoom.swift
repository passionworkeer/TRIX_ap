import Foundation

/// 计时器状态
enum TimerState: String, Codable {
    case idle
    case running
    case paused
    case completed
    case focusing
    case resting
}

/// 学习房间成员 - 与 Web 端保持一致
struct StudyRoomMember: Codable, Identifiable {
    var id: String { userId }
    let userId: String
    let displayName: String
    let avatarUrl: String?
    let joinedAt: Date
    let lastActiveAt: Date
    let status: StudyRoomMemberStatus

    enum CodingKeys: String, CodingKey {
        case userId = "user_id"
        case displayName = "display_name"
        case avatarUrl = "avatar_url"
        case joinedAt = "joined_at"
        case lastActiveAt = "last_active_at"
        case status
    }
}

/// 学习房间会话状态 - 匹配 Web 端定义
enum StudyRoomSessionState: String, Codable {
    case idle
    case focusing
    case resting
}

/// 学习房间成员状态
enum StudyRoomMemberStatus: String, Codable {
    case online
    case focusing
    case resting
}

/// 房间主机操作
enum StudyRoomHostAction: String, Codable {
    case startFocus = "start_focus"
    case pause
    case end
}

/// 学习房间计时器状态 - 与 Web 端保持一致
struct StudyRoomTimerState: Codable {
    let durationSeconds: Int
    let startedAt: Date
    let endsAt: Date
    let remainingSeconds: Int

    enum CodingKeys: String, CodingKey {
        case durationSeconds = "duration_seconds"
        case startedAt = "started_at"
        case endsAt = "ends_at"
        case remainingSeconds = "remaining_seconds"
    }
}

/// 学习房间状态 - 与 Web 端保持一致
struct StudyRoomState: Codable, Identifiable {
    var id: String { roomCode }
    let roomCode: String
    let hostUserId: String
    let sessionState: StudyRoomSessionState
    let members: [StudyRoomMember]
    let maxMembers: Int
    let version: Int
    let createdAt: Date
    let updatedAt: Date
    let timer: StudyRoomTimerState?

    enum CodingKeys: String, CodingKey {
        case roomCode = "room_code"
        case hostUserId = "host_user_id"
        case sessionState = "session_state"
        case members
        case maxMembers = "max_members"
        case version
        case createdAt = "created_at"
        case updatedAt = "updated_at"
        case timer
    }
}

/// 学习房间状态事件
struct StudyRoomStateEvent: Codable {
    let roomCode: String
    let reason: String
    let room: StudyRoomState?
    let serverTs: Date

    enum CodingKeys: String, CodingKey {
        case roomCode = "room_code"
        case reason
        case room
        case serverTs = "server_ts"
    }
}

/// 学习房间确认负载
struct StudyRoomAckPayload: Codable {
    let success: Bool
    let code: String?
    let error: String?
    let roomCode: String?
    let room: StudyRoomState?

    enum CodingKeys: String, CodingKey {
        case success
        case code
        case error
        case roomCode = "room_code"
        case room
    }
}

/// 学习房间模型（简化版）
struct StudyRoom: Codable, Identifiable {
    let id: String
    let roomCode: String
    let name: String
    let hostUserId: String
    let maxMembers: Int
    let members: [StudyRoomMember]
    let sessionState: StudyRoomSessionState
    let createdAt: Date
    let updatedAt: Date

    enum CodingKeys: String, CodingKey {
        case id
        case roomCode = "room_code"
        case name
        case hostUserId = "host_user_id"
        case maxMembers = "max_members"
        case members
        case sessionState = "session_state"
        case createdAt = "created_at"
        case updatedAt = "updated_at"
    }
}

/// 每日学习数据
struct DailyStudyData: Codable, Identifiable {
    var id: String { date }
    let date: String
    let totalMinutes: Int
    let sessionCount: Int

    enum CodingKeys: String, CodingKey {
        case date
        case totalMinutes = "total_minutes"
        case sessionCount = "session_count"
    }
}

/// 周学习数据响应
struct WeeklyStudyDataResponse: Codable {
    let success: Bool
    let data: [DailyStudyData]
}

// MARK: - Native channel and legacy storage

enum StudyRoomCode {
    /// Legacy invitations used six ASCII letters/digits. The native channel
    /// now generates ROOM_ followed by six bytes written as uppercase hex.
    static func normalized(_ raw: String) -> String? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.utf8.allSatisfy({ $0 < 128 }) else { return nil }
        let code = trimmed.uppercased()
        if code.count == 6, code.allSatisfy({ $0.isLetter || $0.isNumber }) { return code }
        guard code.count == 17, code.hasPrefix("ROOM_"),
              code.dropFirst(5).allSatisfy(\.isHexDigit) else { return nil }
        return code
    }
}

/// Keep the original CodingKeys and synthesized Encodable implementation for
/// persisted rooms. Native HTTP and WebSocket messages use the same camelCase
/// field names and Unix millisecond timestamps.
private struct RoomFields<Key: CodingKey> {
    private struct Field: CodingKey {
        let stringValue: String
        var intValue: Int? { nil }
        init(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { return nil }
    }

    private let values: KeyedDecodingContainer<Field>

    init(_ decoder: Decoder) throws {
        values = try decoder.container(keyedBy: Field.self)
    }

    private func field(_ key: Key) -> Field {
        let legacy = key.stringValue
        let parts = legacy.split(separator: "_")
        let name = String(parts.first ?? "") + parts.dropFirst().map { $0.capitalized }.joined()
        let native = Field(stringValue: name)
        return values.contains(native) ? native : Field(stringValue: legacy)
    }

    func required<T: Decodable>(_ key: Key) throws -> T {
        try values.decode(T.self, forKey: field(key))
    }

    func optional<T: Decodable>(_ key: Key) throws -> T? {
        try values.decodeIfPresent(T.self, forKey: field(key))
    }

    func date(_ key: Key, default fallback: Date? = nil) throws -> Date {
        let name = field(key)
        if !values.contains(name), let fallback { return fallback }
        let native = name.stringValue != key.stringValue
        // The old server also emitted snake_case Unix milliseconds. Numeric
        // dates from JSONEncoder's default strategy count seconds since 2001.
        if !native, (try? values.decode(Double.self, forKey: name)) ?? 0 < 100_000_000_000 {
            return try values.decode(Date.self, forKey: name)
        }
        let milliseconds = try values.decode(Double.self, forKey: name)
        guard (0...253_402_300_799_999).contains(milliseconds) else {
            throw invalid(key)
        }
        return Date(timeIntervalSince1970: milliseconds / 1000)
    }

    func identifier(_ key: Key) throws -> String {
        let value: String = try required(key)
        guard !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { throw invalid(key) }
        return value
    }

    func invalid(_ key: Key) -> DecodingError {
        .dataCorruptedError(forKey: field(key), in: values, debugDescription: "Invalid study room field")
    }
}

extension StudyRoomMember {
    init(from decoder: Decoder) throws {
        let fields = try RoomFields<CodingKeys>(decoder)
        userId = try fields.identifier(.userId)
        displayName = try fields.required(.displayName)
        avatarUrl = try fields.optional(.avatarUrl)
        joinedAt = try fields.date(.joinedAt)
        lastActiveAt = try fields.date(.lastActiveAt, default: joinedAt)
        status = try fields.optional(.status) ?? .online
    }
}

extension StudyRoomTimerState {
    init(from decoder: Decoder) throws {
        let fields = try RoomFields<CodingKeys>(decoder)
        durationSeconds = try fields.required(.durationSeconds)
        guard durationSeconds > 0 else { throw fields.invalid(.durationSeconds) }
        startedAt = try fields.date(.startedAt)
        endsAt = try fields.date(.endsAt)
        guard endsAt >= startedAt else { throw fields.invalid(.endsAt) }
        remainingSeconds = try fields.required(.remainingSeconds)
        guard (0...durationSeconds).contains(remainingSeconds) else { throw fields.invalid(.remainingSeconds) }
    }
}

extension StudyRoomState {
    init(from decoder: Decoder) throws {
        let fields = try RoomFields<CodingKeys>(decoder)
        roomCode = try fields.identifier(.roomCode)
        hostUserId = try fields.identifier(.hostUserId)
        sessionState = try fields.required(.sessionState)
        members = try fields.required(.members)
        guard Set(members.map(\.userId)).count == members.count else { throw fields.invalid(.members) }
        maxMembers = try fields.optional(.maxMembers) ?? 10
        guard maxMembers > 0, members.count <= maxMembers else { throw fields.invalid(.maxMembers) }
        version = try fields.optional(.version) ?? 1
        guard version > 0 else { throw fields.invalid(.version) }
        createdAt = try fields.date(.createdAt)
        updatedAt = try fields.date(.updatedAt, default: createdAt)
        timer = try fields.optional(.timer)
    }

    /// The server stores the starting duration, not a per-second countdown.
    /// On pause it stamps all resting members. A subsequent join changes the
    /// room's updatedAt without changing the original pause time.
    func remainingSeconds(at date: Date) -> Int? {
        guard sessionState != .idle, let timer else { return nil }
        let reference: Date
        if sessionState == .resting {
            reference = members.filter { $0.status == .resting }.map(\.lastActiveAt).min() ?? updatedAt
        } else {
            reference = date
        }
        let seconds = timer.endsAt.timeIntervalSince(reference).rounded(.up)
        guard seconds > 0 else { return 0 }
        let limit = max(0, min(timer.durationSeconds, timer.remainingSeconds))
        return seconds >= Double(limit) ? limit : Int(seconds)
    }
}

extension StudyRoomStateEvent {
    init(from decoder: Decoder) throws {
        let fields = try RoomFields<CodingKeys>(decoder)
        roomCode = try fields.identifier(.roomCode)
        reason = try fields.identifier(.reason)
        room = try fields.optional(.room)
        serverTs = try fields.date(.serverTs)
        guard reason == "deleted" ? room == nil : room?.roomCode == roomCode else {
            throw fields.invalid(.room)
        }
    }
}

extension StudyRoomAckPayload {
    init(from decoder: Decoder) throws {
        let fields = try RoomFields<CodingKeys>(decoder)
        success = try fields.required(.success)
        code = try fields.optional(.code)
        error = try fields.optional(.error)
        roomCode = try fields.optional(.roomCode)
        room = try fields.optional(.room)
        if let room, let roomCode, roomCode != room.roomCode { throw fields.invalid(.roomCode) }
    }
}

extension StudyRoom {
    init(from decoder: Decoder) throws {
        let fields = try RoomFields<CodingKeys>(decoder)
        let state = try StudyRoomState(from: decoder)
        id = try fields.optional(.id) ?? state.roomCode
        name = try fields.optional(.name) ?? "Room \(state.roomCode)"
        roomCode = state.roomCode
        hostUserId = state.hostUserId
        maxMembers = state.maxMembers
        members = state.members
        sessionState = state.sessionState
        createdAt = state.createdAt
        updatedAt = state.updatedAt
    }
}
