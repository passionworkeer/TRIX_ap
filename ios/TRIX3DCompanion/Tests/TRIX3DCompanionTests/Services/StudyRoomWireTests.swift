import Foundation
import XCTest
@testable import TRIX3DCompanion

final class StudyRoomWireTests: XCTestCase {
    private let room = """
    {
      "roomCode": "ROOM_012345ABCDEF",
      "hostUserId": "host",
      "sessionState": "focusing",
      "members": [
        {"userId":"host","displayName":"Ada","joinedAt":1700000000123,
         "lastActiveAt":1700000002123,"status":"focusing"},
        {"userId":"guest","displayName":"林","avatarUrl":null,"joinedAt":1700000001123,
         "lastActiveAt":1700000002123,"status":"focusing"}
      ],
      "maxMembers": 4, "version": 3, "createdAt": 1700000000123, "updatedAt": 1700000002123,
      "timer":{"durationSeconds":2700,"startedAt":1700000002123,
               "endsAt":1700002702123,"remainingSeconds":2700}
    }
    """

    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }

    func testNativeAcknowledgementIncludesMembersAndMillisecondTimer() throws {
        let response = try decode(StudyRoomAckPayload.self, #"{"success":true,"room":\#(room)}"#)
        XCTAssertTrue(response.success)
        let state = try XCTUnwrap(response.room)
        XCTAssertEqual(state.roomCode, "ROOM_012345ABCDEF")
        XCTAssertEqual(state.hostUserId, "host")
        XCTAssertEqual(state.version, 3)
        XCTAssertEqual(state.maxMembers, 4)
        XCTAssertEqual(state.sessionState, .focusing)
        XCTAssertEqual(state.createdAt.timeIntervalSince1970, 1_700_000_000.123, accuracy: 0.0001)
        XCTAssertEqual(state.updatedAt.timeIntervalSince1970, 1_700_000_002.123, accuracy: 0.0001)
        XCTAssertEqual(state.members.map(\.userId), ["host", "guest"])
        let guest = try XCTUnwrap(state.members.last)
        XCTAssertNil(guest.avatarUrl)
        XCTAssertEqual(guest.displayName, "林")
        XCTAssertEqual(guest.joinedAt.timeIntervalSince1970, 1_700_000_001.123, accuracy: 0.0001)
        XCTAssertEqual(guest.lastActiveAt, state.updatedAt)
        let timer = try XCTUnwrap(state.timer)
        XCTAssertEqual(timer.startedAt, state.updatedAt)
        XCTAssertEqual(timer.endsAt.timeIntervalSince1970, 1_700_002_702.123, accuracy: 0.0001)
        XCTAssertEqual(timer.durationSeconds, 2700)
        XCTAssertEqual(timer.remainingSeconds, 2700)
    }

    func testEventAndDeletionUseTheSameClock() throws {
        let event = try decode(StudyRoomStateEvent.self, """
        {"roomCode":"ROOM_012345ABCDEF","reason":"state_changed","room":\(room),"serverTs":1700000002123}
        """)
        XCTAssertEqual(event.roomCode, event.room?.roomCode)
        XCTAssertEqual(event.serverTs, event.room?.updatedAt)
        let deletion = try decode(StudyRoomStateEvent.self, """
        {"room_code":"ABC123","reason":"deleted","room":null,"server_ts":1700000002123}
        """)
        XCTAssertEqual(deletion.reason, "deleted")
        XCTAssertEqual(deletion.serverTs.timeIntervalSince1970, 1_700_000_002.123, accuracy: 0.0001)
        XCTAssertNil(deletion.room)
        XCTAssertTrue(try decode(StudyRoomAckPayload.self, #"{"success":true}"#).success)
    }

    func testLegacySnakeCaseServerMilliseconds() throws {
        let json = """
        {"room_code":"ABC123","host_user_id":"host","session_state":"idle",
         "members":[{"user_id":"host","display_name":"Ada","avatar_url":"avatar",
                     "joined_at":1700000000123,"last_active_at":1700000000123,"status":"online"}],
         "max_members":4,"version":1,"created_at":1700000000123,"updated_at":1700000000123,"timer":null}
        """
        let state = try decode(StudyRoomState.self, json)
        XCTAssertEqual(state.roomCode, "ABC123")
        XCTAssertEqual(state.createdAt.timeIntervalSince1970, 1_700_000_000.123, accuracy: 0.0001)
        XCTAssertEqual(state.members.first?.joinedAt, state.createdAt)
        XCTAssertEqual(state.members.first?.avatarUrl, "avatar")
        XCTAssertNil(state.timer)
    }

    func testPersistedSnakeCaseRespectsDefaultAndISO8601DateStrategies() throws {
        let instant = Date(timeIntervalSinceReferenceDate: 700_000_000)
        let state = StudyRoomState(
            roomCode: "ABC123", hostUserId: "owner", sessionState: .idle, members: [],
            maxMembers: 4, version: 1, createdAt: instant, updatedAt: instant, timer: nil
        )
        for iso in [false, true] {
            let encoder = JSONEncoder()
            let decoder = JSONDecoder()
            if iso {
                encoder.dateEncodingStrategy = .iso8601
                decoder.dateDecodingStrategy = .iso8601
            }
            let data = try encoder.encode(state)
            let json = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
            XCTAssertEqual(json["room_code"] as? String, "ABC123")
            XCTAssertNil(json["roomCode"])
            if !iso {
                XCTAssertEqual(json["created_at"] as? Double, 700_000_000)
            }
            let decoded = try decoder.decode(StudyRoomState.self, from: data)
            XCTAssertEqual(decoded.createdAt, instant)
            XCTAssertEqual(decoded.updatedAt, instant)
        }
    }

    func testMalformedSnapshotsDoNotInventMembersOrTimes() throws {
        for (before, after) in [
            (#""hostUserId": "host""#, #""hostUserId": """#),
            (#""userId":"guest""#, #""userId":"host""#),
            (#""joinedAt":1700000000123"#, #""missing":1700000000123"#),
            (#""createdAt": 1700000000123"#, #""createdAt": "bad""#),
            (#""updatedAt": 1700000002123"#, #""updatedAt": 1e100"#),
            (#""version": 3"#, #""version": -1"#),
            (#""maxMembers": 4"#, #""maxMembers": 0"#),
            (#""status":"focusing""#, #""status":"other""#),
            (#""durationSeconds":2700"#, #""durationSeconds":-1"#),
            (#""remainingSeconds":2700"#, #""remainingSeconds":2701"#)
        ] {
            let invalid = room.replacingOccurrences(of: before, with: after)
            XCTAssertNotEqual(invalid, room)
            XCTAssertThrowsError(try decode(StudyRoomState.self, invalid), before)
        }
    }
}

extension StudyRoomWireTests {
    func testRoomCodesNormalizeOnlyNativeAndLegacyInvitations() {
        XCTAssertEqual(StudyRoomCode.normalized("  abc123\n"), "ABC123")
        XCTAssertEqual(StudyRoomCode.normalized(" \nroom_abcDef012345 "), "ROOM_ABCDEF012345")
        for invalid in [
            "", "12345", "ABC1234", "ABC?23", "12345/", "ß1234", "ＡＢＣ１２３", "ROOM_012345ABCDE",
            "ROOM_123456789ABCG", "ROOM_012345ABCDEG", "ROOM012345678901", "room_abc 01234567"
        ] {
            XCTAssertNil(StudyRoomCode.normalized(invalid), invalid)
        }
    }

    func testOlderSnapshotMissingOptionalMetadataUsesExistingDates() throws {
        let json = """
        {"room_code":"ABC123","host_user_id":"host","session_state":"idle",
         "members":[{"user_id":"host","display_name":"Ada","joined_at":700000000}],
         "created_at":700000000}
        """
        let state = try decode(StudyRoomState.self, json)
        XCTAssertEqual(state.version, 1)
        XCTAssertEqual(state.maxMembers, 10)
        XCTAssertEqual(state.createdAt, state.updatedAt)
        XCTAssertEqual(state.createdAt.timeIntervalSinceReferenceDate, 700_000_000)
        XCTAssertEqual(state.members.first?.lastActiveAt, state.createdAt)
        XCTAssertEqual(state.members.first?.status, .online)
        XCTAssertNil(state.remainingSeconds(at: Date()))
        let summary = try decode(StudyRoom.self, room)
        XCTAssertEqual(summary.id, "ROOM_012345ABCDEF")
        XCTAssertEqual(summary.members.count, 2)
    }

    func testTimerUsesDeadlineAndFreezesOnPauseEvenAfterOtherJoins() throws {
        let state = try decode(StudyRoomState.self, room)
        let start = try XCTUnwrap(state.timer?.startedAt)
        XCTAssertEqual(state.remainingSeconds(at: start.addingTimeInterval(-30)), 2700)
        XCTAssertEqual(state.remainingSeconds(at: start.addingTimeInterval(90.1)), 2610)
        XCTAssertEqual(state.remainingSeconds(at: start.addingTimeInterval(4000)), 0)
        let pause = room.replacingOccurrences(of: "focusing", with: "resting")
            .replacingOccurrences(of: #""lastActiveAt":1700000002123"#, with: #""lastActiveAt":1700000092123"#)
            .replacingOccurrences(of: #""updatedAt": 1700000002123"#, with: #""updatedAt": 1700000302123"#)
        let paused = try decode(StudyRoomState.self, pause)
        XCTAssertEqual(paused.remainingSeconds(at: start.addingTimeInterval(5000)), 2610)
    }

    func testNestedLegacyRoundTripAndConflictingEventIdentity() throws {
        let state = try decode(StudyRoomState.self, room)
        let archived = try JSONEncoder().encode(state)
        let restored = try JSONDecoder().decode(StudyRoomState.self, from: archived)
        XCTAssertEqual(restored.timer?.startedAt, state.timer?.startedAt)
        XCTAssertEqual(restored.members.last?.joinedAt, state.members.last?.joinedAt)
        let mismatch = """
        {"roomCode":"OTHER1","reason":"state_changed","room":\(room),"serverTs":1700000002123}
        """
        XCTAssertThrowsError(try decode(StudyRoomStateEvent.self, mismatch))
        XCTAssertThrowsError(try decode(StudyRoomStateEvent.self,
                                        #"{"roomCode":"ABC123","reason":"member_left","serverTs":1700000002123}"#))
    }
}
