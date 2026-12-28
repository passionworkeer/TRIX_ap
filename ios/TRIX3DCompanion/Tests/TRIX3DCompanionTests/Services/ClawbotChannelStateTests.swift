import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif
import XCTest
@testable import TRIX3DCompanion

final class ClawbotChannelStateTests: XCTestCase {
    private let echo: [String: Any] = [
        "conversationId": "chat", "direction": "inbound", "id": "server",
        "senderId": "paired-peer", "text": "hello", "createdAt": 1_700_000_000_123,
        "metadata": ["clientId": "device", "localId": "local"],
        "attachments": [["publicUrl": "https://example.invalid/attachment.jpg", "mimeType": "image/jpeg"]]
    ]
    private let bot: [String: Any] = [
        "id": "answer", "direction": "outbound", "text": "welcome",
        "replyToMessageId": "server", "createdAt": 1_700_000_000_200
    ]

    private func deliver(_ event: [String: Any], to chat: inout ClawbotTranscript) -> ClawbotMessage? {
        chat.receive(event, conversationID: "chat", deviceID: "device")
    }

    func testParallelSendsAcrossEveryOrderingOfHTTPAndRealtimeEvents() throws {
        for order in ["her", "hre", "ehr", "erh", "rhe", "reh"] {
            var chat = ClawbotTranscript()
            chat.begin("local")
            chat.begin("other")
            var spoken = [String]()
            for event in order {
                if event == "h" {
                    let placeholder = ClawbotMessage(id: "server", content: "pending", contentType: .text,
                        mediaUrl: nil, mediaMimeType: nil, timestamp: Date(), sender: .user)
                    chat.acknowledge(localID: "local", placeholder: placeholder)
                } else {
                    let payload = ["conversationId": "chat", "message": event == "e" ? echo : bot] as [String: Any]
                    if let reply = deliver(payload, to: &chat) { spoken.append(reply.content) }
                }
            }
            XCTAssertNil(deliver(bot, to: &chat))
            XCTAssertEqual(spoken, ["welcome"], order)
            XCTAssertEqual(chat.pending, ["other"], order)
            XCTAssertEqual(chat.messages.map(\.id), ["server", "answer"], order)
            XCTAssertEqual(chat.messages.map(\.sender), [.user, .bot])
            let user = try XCTUnwrap(chat.messages.first)
            XCTAssertEqual(user.timestamp.timeIntervalSince1970, 1_700_000_000.123, accuracy: 0.0001)
            XCTAssertEqual(user.content, "hello")
            XCTAssertEqual(user.mediaUrl, "https://example.invalid/attachment.jpg")
            chat.cancel("other")
            XCTAssertTrue(chat.pending.isEmpty)
        }
    }

    func testOldSendersUnknownPeersAndUnrelatedConversations() {
        var chat = ClawbotTranscript()
        XCTAssertNil(deliver(["conversationId": "elsewhere", "message": bot], to: &chat))
        XCTAssertNil(deliver(["message": ["conversationId": "elsewhere", "id": "s", "sender": "bot"]], to: &chat))
        XCTAssertNil(deliver(["text": "missing id"], to: &chat))
        XCTAssertTrue(chat.messages.isEmpty)
        for (index, sender) in ["agent", "BOT", "openclaw:a", "unknown", "other-device"].enumerated() {
            let result = deliver(["id": String(index), "sender": sender, "content": "x"], to: &chat)
            XCTAssertEqual(result?.content, index < 3 ? "x" : nil)
        }
        XCTAssertNil(deliver(["direction": "inbound", "id": "explicit", "senderId": "bot"], to: &chat))
        XCTAssertEqual(chat.messages.filter { $0.sender == .user }.count, 3)
    }

    func testOtherDeviceDoesNotClaimLocalReplyKeyOrClearAnotherRequest() {
        var chat = ClawbotTranscript()
        chat.begin("local")
        var foreign = echo
        foreign["metadata"] = ["clientId": "other", "localId": "local"]
        XCTAssertNil(deliver(foreign, to: &chat))
        XCTAssertEqual(deliver(bot, to: &chat)?.id, "answer")
        XCTAssertEqual(deliver(["direction": "outbound", "id": "unprompted"], to: &chat)?.id, "unprompted")
        XCTAssertEqual(chat.pending, ["local"])
        chat.resetPending()
        XCTAssertTrue(chat.pending.isEmpty)
    }

    func testLateHistoryFillsGapsWithoutOverwritingLiveEventsOrSpeakingAgain() throws {
        var chat = ClawbotTranscript()
        XCTAssertEqual(deliver(bot, to: &chat)?.content, "welcome")
        var older = bot
        older["text"] = "outdated"
        let data = try JSONSerialization.data(withJSONObject: ["messages": [
            older, echo, echo, ["id": "alien", "conversationId": "elsewhere"]
        ]])
        let history = try JSONDecoder().decode(ConversationMessagesResponse.self, from: data)
        chat.mergeHistory(history.messages, conversationID: "chat", deviceID: "device")
        XCTAssertEqual(chat.messages.map(\.content), ["hello", "welcome"])
        XCTAssertEqual(chat.messages.map(\.sender), [.user, .bot])
        XCTAssertNil(deliver(bot, to: &chat))
    }

    func testRoomRequestsBindThePairedConversationAndValidateCodes() throws {
        let api = ClawbotRoomAPI(baseURL: "https://example.invalid/", conversationID: "chat",
                                 clientToken: "fixture", userID: "host", session: .shared)
        XCTAssertThrowsError(try api.request(code: "room/unknown"))
        for req in [try api.request(), try api.request(code: " abc123 "),
                    try api.request(code: "room_012345abcdef", action: "join", body: ["displayName": "Ada"])] {
            XCTAssertEqual(req.value(forHTTPHeaderField: "x-trix-conversation-id"), "chat")
            XCTAssertEqual(req.value(forHTTPHeaderField: "x-trix-client-token"), "fixture")
            XCTAssertNil(req.url?.query)
            if req.httpMethod == "POST" {
                XCTAssertEqual(req.url?.path, "/api/study-rooms/ROOM_012345ABCDEF/join")
                let data = try XCTUnwrap(req.httpBody)
                let body = try JSONDecoder().decode([String: String].self, from: data)
                XCTAssertEqual(body, ["displayName": "Ada", "userId": "host"])
            }
        }
    }

    private func room(_ code: String, _ version: Int, member: String = "host") -> StudyRoomState {
        let now = Date(timeIntervalSince1970: Double(version))
        let person = StudyRoomMember(userId: member, displayName: "Ada", avatarUrl: nil,
                                     joinedAt: now, lastActiveAt: now, status: .online)
        return StudyRoomState(roomCode: code, hostUserId: member, sessionState: .idle, members: [person],
                              maxMembers: 8, version: version, createdAt: now, updatedAt: now, timer: nil)
    }

    private func event(_ code: String, _ version: Int, member: String = "host") -> StudyRoomStateEvent {
        let value = room(code, version, member: member)
        return StudyRoomStateEvent(roomCode: code, reason: "state_changed", room: value, serverTs: value.updatedAt)
    }

    func testRoomEventsCannotSelectOtherRoomsOrUndoNewerState() throws {
        var rooms = ClawbotRoomSession()
        let stale = rooms.beginEntry(code: "ABC123")
        let ticket = rooms.beginEntry(code: "XYZ456")
        XCTAssertThrowsError(try rooms.completeEntry(stale, room: room("ABC123", 1), userID: "host"))
        XCTAssertFalse(rooms.receive(event("XYZ456", 4), userID: "host"))
        XCTAssertFalse(rooms.receive(event("XYZ456", 3), userID: "host"))
        XCTAssertNil(rooms.current)
        let selected = try rooms.completeEntry(ticket, room: room("XYZ456", 2), userID: "host")
        XCTAssertEqual(selected.version, 4)
        XCTAssertFalse(rooms.receive(event("ABC123", 6), userID: "host"))
        XCTAssertFalse(rooms.receive(event("XYZ456", 4), userID: "host"))
        XCTAssertTrue(rooms.receive(event("XYZ456", 5), userID: "host"))
        XCTAssertEqual(try rooms.completeAction(selected, ticket: ticket, userID: "host").version, 5)
        rooms.leave("ABC123", ticket: ticket)
        XCTAssertEqual(rooms.current?.roomCode, "XYZ456")
        XCTAssertTrue(rooms.receive(event("XYZ456", 6, member: "peer"), userID: "host"))
        XCTAssertNil(rooms.current)
        XCTAssertThrowsError(try rooms.completeAction(selected, ticket: ticket, userID: "host"))
    }

    func testDeletionOnlyClearsMatchingRoomAndCannotBeUndoneByLateJoin() throws {
        var rooms = ClawbotRoomSession()
        let ticket = rooms.beginEntry(code: nil)
        _ = try rooms.completeEntry(ticket, room: room("ABC123", 1), userID: "host")
        let deletion = StudyRoomStateEvent(roomCode: "XYZ456", reason: "deleted", room: nil, serverTs: Date())
        XCTAssertFalse(rooms.receive(deletion, userID: "host"))
        XCTAssertEqual(rooms.current?.roomCode, "ABC123")
        let next = rooms.beginEntry(code: "XYZ456")
        XCTAssertFalse(rooms.receive(deletion, userID: "host"))
        XCTAssertThrowsError(try rooms.completeEntry(next, room: room("XYZ456", 1), userID: "host"))
        XCTAssertNil(rooms.current)
    }
}
