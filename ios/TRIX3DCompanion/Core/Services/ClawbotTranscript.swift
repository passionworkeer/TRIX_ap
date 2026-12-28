import Foundation

/// 消息内容类型
enum ClawbotMessageContentType: String, Codable {
    case text
    case image
    case video
    case file
    case mixed
}

/// Clawbot 消息
struct ClawbotMessage: Codable, Identifiable, Equatable {
    let id: String
    let content: String
    let contentType: ClawbotMessageContentType
    let mediaUrl: String?
    let mediaMimeType: String?
    let timestamp: Date
    let sender: MessageSender

    enum MessageSender: String, Codable {
        case user
        case bot
    }
}

/// 消息响应
struct MessageResponse: Codable {
    struct MessageEnvelope: Codable {
        let id: String
    }

    let message: MessageEnvelope?

    var messageId: String? {
        message?.id
    }
}

struct ConversationMessagesResponse: Codable {
    struct MessageAttachment: Codable {
        let id: String?
        let publicUrl: String?
        let url: String?
        let mimeType: String?
    }

    struct Origin: Codable {
        let clientId: String?
        let localId: String?
    }

    struct MessageItem: Codable {
        let id: String
        let conversationId: String?
        let metadata: Origin?
        let direction: String?
        let text: String?
        let attachments: [MessageAttachment]?
        let senderId: String?
        // Flat events emitted by earlier gateways.
        let sender: String?
        let content: String?
        let mediaUrl: String?
        let mediaMimeType: String?
        let timestamp: Int?
        let createdAt: Int?
        let replyToMessageId: String?
    }

    let messages: [MessageItem]
    let agentOnline: Bool?
}

extension ConversationMessagesResponse.MessageItem {
    var author: ClawbotMessage.MessageSender {
        switch direction?.lowercased() {
        case "inbound": return .user
        case "outbound": return .bot
        default:
            let legacy = (sender ?? senderId ?? "").lowercased()
            return legacy == "agent" || legacy == "bot" || legacy.hasPrefix("openclaw:") ? .bot : .user
        }
    }

    var displayMessage: ClawbotMessage {
        let media = attachments?.first
        return ClawbotMessage(
            id: id,
            content: text ?? content ?? "",
            contentType: media == nil && mediaUrl == nil ? .text : .mixed,
            mediaUrl: media?.publicUrl ?? media?.url ?? mediaUrl,
            mediaMimeType: media?.mimeType ?? mediaMimeType,
            timestamp: (createdAt ?? timestamp).map { Date(timeIntervalSince1970: Double($0) / 1000) } ?? Date(),
            sender: author
        )
    }
}

/// An HTTP acknowledgement, the user's own echo and a reply can arrive in any order.
struct ClawbotTranscript {
    typealias Item = ConversationMessagesResponse.MessageItem
    private(set) var messages: [ClawbotMessage] = []
    private(set) var pending = Set<String>()
    private var localIDs: [String: String] = [:]
    private var earlyReplies: [String] = []
    private var provisional = Set<String>()

    mutating func begin(_ localID: String) {
        pending.insert(localID)
    }

    mutating func cancel(_ localID: String) {
        pending.remove(localID)
        localIDs = localIDs.filter { $0.value != localID }
        if pending.isEmpty { earlyReplies.removeAll() }
    }

    mutating func resetPending() {
        pending.removeAll()
        localIDs.removeAll()
        earlyReplies.removeAll()
    }

    private mutating func bind(serverID: String, localID: String) {
        guard pending.contains(localID) else { return }
        if let index = earlyReplies.firstIndex(of: serverID) {
            earlyReplies.remove(at: index)
            cancel(localID)
        } else {
            localIDs[serverID] = localID
        }
    }

    private mutating func correlate(_ item: Item, deviceID: String?) {
        if item.author == .user {
            if let deviceID, !deviceID.isEmpty, item.metadata?.clientId == deviceID,
               let localID = item.metadata?.localId {
                bind(serverID: item.id, localID: localID)
            }
            return
        }
        guard let target = item.replyToMessageId, !target.isEmpty, !pending.isEmpty else { return }
        if let localID = localIDs[target] {
            cancel(localID)
        } else if pending.contains(target) {
            cancel(target)
        } else if !earlyReplies.contains(target) {
            // A reply may belong to another device. Keep this buffer bounded.
            if earlyReplies.count >= 128 { earlyReplies.removeFirst() }
            earlyReplies.append(target)
        }
    }

    mutating func acknowledge(localID: String, placeholder: ClawbotMessage) {
        bind(serverID: placeholder.id, localID: localID)
        // The echo has server timestamps and uploaded attachment URLs. Keep it.
        if !messages.contains(where: { $0.id == placeholder.id }) {
            provisional.insert(placeholder.id)
            messages.append(placeholder)
        }
    }

    /// Returns only a newly received bot message. History, echoes and duplicates never play speech.
    mutating func receive(_ payload: [String: Any], conversationID: String, deviceID: String?) -> ClawbotMessage? {
        let body = payload["message"] as? [String: Any] ?? payload
        guard payload["conversationId"] == nil || payload["conversationId"] as? String == conversationID,
              let data = try? JSONSerialization.data(withJSONObject: body),
              let item = try? JSONDecoder().decode(Item.self, from: data),
              !item.id.isEmpty, item.conversationId == nil || item.conversationId == conversationID
        else { return nil }

        let index = messages.firstIndex { $0.id == item.id }
        if let index {
            guard provisional.contains(item.id), item.author == .user else { return nil }
            provisional.remove(item.id)
            messages.remove(at: index)
        }
        correlate(item, deviceID: deviceID)
        let message = item.displayMessage
        let position = messages.lastIndex { $0.timestamp <= message.timestamp }.map { $0 + 1 } ?? 0
        messages.insert(message, at: position)
        return message.sender == .bot ? message : nil
    }

    mutating func mergeHistory(_ items: [Item], conversationID: String, deviceID: String?) {
        var byID = Dictionary(uniqueKeysWithValues: messages.map { ($0.id, $0) })
        for item in items where !item.id.isEmpty && (item.conversationId == nil || item.conversationId == conversationID) {
            guard byID[item.id] == nil || provisional.remove(item.id) != nil else { continue }
            correlate(item, deviceID: deviceID)
            byID[item.id] = item.displayMessage
        }
        messages = byID.values.sorted {
            $0.timestamp == $1.timestamp ? $0.id < $1.id : $0.timestamp < $1.timestamp
        }
    }
}
