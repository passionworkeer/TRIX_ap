//
//  ClawbotChannelService.swift
//  TRIX3DCompanion
//
//  Clawbot Channel Service - 连接 OpenClaw 后端配对服务
//  基于 OpenClaw Gateway Protocol 原生 WebSocket 协议
//  协议规范: https://github.com/trix3d/trix-openclaw-native/blob/main/docs/protocol.md
//

import Foundation
import Combine
import AVFoundation
import UIKit

private let userWebSocketProtocol = "trix-user"
private let userWebSocketTokenProtocolPrefix = "trix-auth."

// MARK: - Native WebSocket Client Adapter

/// 原生 WebSocket 客户端适配器 - 替代 Socket.IO
private final class NativeWebSocketClient: NSObject, URLSessionWebSocketDelegate, @unchecked Sendable {

    // MARK: - Types

    enum Event: Sendable {
        case connected(Data)
        case disconnected(Error?)
        case message(Data)
    }

    // MARK: - Properties

    private var webSocketTask: URLSessionWebSocketTask?
    private var messageHandler: ((Event) -> Void)?
    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = true
        return URLSession(configuration: config, delegate: self, delegateQueue: nil)
    }()

    // MARK: - Connection

    /// 连接 WebSocket - URL 格式: ws://host:port/ws?role=user&conversationId=xxx&clientId=xxx
    func connect(to url: URL, protocols: [String] = []) {
        disconnect()

        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        if !protocols.isEmpty {
            request.setValue(protocols.joined(separator: ", "), forHTTPHeaderField: "Sec-WebSocket-Protocol")
        }

        let task = session.webSocketTask(with: request)
        webSocketTask = task
        task.resume()
        receiveNext(on: task)
    }

    /// 断开连接
    func disconnect() {
        webSocketTask?.cancel(with: .goingAway, reason: nil)
        webSocketTask = nil
    }

    func ping() {
        guard let task = webSocketTask else { return }
        task.sendPing { [weak self] error in
            guard let error else { return }
            DispatchQueue.main.async { [weak self] in self?.closed(task, error: error) }
        }
    }

    /// 设置消息处理器
    func setMessageHandler(_ handler: @escaping (Event) -> Void) {
        self.messageHandler = handler
    }

    // MARK: - Private

    // All socket changes and event delivery run on the main queue. Completion
    // callbacks from a cancelled task must not reconnect or read its successor.
    private func receiveNext(on task: URLSessionWebSocketTask) {
        task.receive { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.webSocketTask === task else { return }
                switch result {
                case .success(let frame):
                    switch frame {
                    case .data(let data): self.messageHandler?(.message(data))
                    case .string(let text): self.messageHandler?(.message(Data(text.utf8)))
                    @unknown default: break
                    }
                    if self.webSocketTask === task { self.receiveNext(on: task) }
                case .failure(let error):
                    self.closed(task, error: error)
                }
            }
        }
    }

    private func closed(_ task: URLSessionWebSocketTask, error: Error?) {
        guard task === webSocketTask else { return }
        disconnect()
        messageHandler?(.disconnected(error))
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didOpenWithProtocol protocolName: String?) {
        DispatchQueue.main.async { [weak self] in
            guard let self, self.webSocketTask === webSocketTask else { return }
            self.messageHandler?(.connected(Data()))
        }
    }

    func urlSession(_ session: URLSession, webSocketTask: URLSessionWebSocketTask,
                    didCloseWith closeCode: URLSessionWebSocketTask.CloseCode, reason: Data?) {
        DispatchQueue.main.async { [weak self] in
            self?.closed(webSocketTask, error: nil)
        }
    }
}

// MARK: - HTTP Client for REST API

/// HTTP 客户端 - 用于配对和消息发送
private final class ChannelHTTPClient: @unchecked Sendable {

    private let session: URLSession
    private let queue = DispatchQueue(label: "com.trix3d.http", qos: .userInitiated)
    var overrideBaseURL: String?

    init() {
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 60
        self.session = URLSession(configuration: config)
    }

    // MARK: - Pairing

    /// 配对请求 - POST /api/pairings/:code/claim
    /// 服务器期望的请求体: { clientId, deviceName, secret? }
    func claimPairing(
        code: String,
        clientId: String,
        deviceName: String,
        accountId: String? = nil,
        secret: String? = nil,
        completion: @escaping (Result<PairingClaimResponse, Error>) -> Void
    ) {
        var body: [String: Any] = [
            "clientId": clientId,
            "deviceName": deviceName
        ]
        if let accountId = accountId, !accountId.isEmpty {
            body["accountId"] = accountId
        }
        if let secret = secret, !secret.isEmpty {
            body["secret"] = secret
        }

        // RESTful 风格的配对端点
        post("/api/pairings/\(code.uppercased())/claim", body: body, headers: authHeaders()) { result in
            switch result {
            case .success(let data):
                do {
                    let response = try JSONDecoder().decode(PairingClaimResponse.self, from: data)
                    completion(.success(response))
                } catch {
                    completion(.failure(error))
                }
            case .failure(let error):
                completion(.failure(error))
            }
        }
    }

    /// 取消配对 - DELETE /api/pairings/:clientId
    func unpair(
        clientId: String,
        clientToken: String,
        completion: @escaping (Result<Void, Error>) -> Void
    ) {
        delete("/api/pairings/\(clientId)", headers: ["Authorization": "Bearer \(clientToken)"]) { result in
            switch result {
            case .success:
                completion(.success(()))
            case .failure(let error):
                completion(.failure(error))
            }
        }
    }

    // MARK: - Messages

    /// 发送消息 - POST /api/messages
    func sendMessage(
        conversationId: String,
        clientToken: String,
        text: String,
        uploadedAttachmentIds: [String] = [],
        localId: String = UUID().uuidString,
        completion: @escaping (Result<MessageResponse, Error>) -> Void
    ) {
        let body: [String: Any] = [
            "conversationId": conversationId,
            "clientToken": clientToken,
            "text": text,
            "uploadedAttachmentIds": uploadedAttachmentIds,
            "localId": localId
        ]

        post("/api/messages", body: body) { result in
            switch result {
            case .success(let data):
                do {
                    let response = try JSONDecoder().decode(MessageResponse.self, from: data)
                    completion(.success(response))
                } catch {
                    completion(.failure(error))
                }
            case .failure(let error):
                completion(.failure(error))
            }
        }
    }

    /// 上传媒体文件 - POST /api/uploads
    func uploadMedia(data: Data, mimeType: String, filename: String, conversationId: String, clientToken: String, completion: @escaping (Result<MediaUploadResponse, Error>) -> Void) {
        var request = URLRequest(url: URL(string: baseURL + "/api/uploads")!)
        request.httpMethod = "POST"
        request.setValue(filename.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? filename, forHTTPHeaderField: "X-File-Name")
        request.setValue(mimeType, forHTTPHeaderField: "X-Mime-Type")
        request.setValue(conversationId, forHTTPHeaderField: "X-Trix-Conversation-Id")
        request.setValue(clientToken, forHTTPHeaderField: "X-Trix-Client-Token")
        request.httpBody = data

        queue.async { [session, request] in
            session.dataTask(with: request) { data, response, error in
                if let error = error {
                    completion(.failure(error))
                    return
                }
                guard let data = data else {
                    completion(.failure(ClawbotError.invalidResponse))
                    return
                }
                do {
                    let resp = try JSONDecoder().decode(MediaUploadResponse.self, from: data)
                    completion(.success(resp))
                } catch {
                    completion(.failure(error))
                }
            }.resume()
        }
    }

    func restorePairingSession(
        accountId: String?,
        clientId: String,
        deviceName: String,
        completion: @escaping (Result<PairingClaimResponse, Error>) -> Void
    ) {
        let body: [String: Any] = [
            "accountId": accountId ?? "default",
            "clientId": clientId,
            "deviceName": deviceName
        ]

        post("/api/client/session/restore", body: body, headers: authHeaders()) { result in
            switch result {
            case .success(let data):
                do {
                    let response = try JSONDecoder().decode(PairingClaimResponse.self, from: data)
                    completion(.success(response))
                } catch {
                    completion(.failure(error))
                }
            case .failure(let error):
                completion(.failure(error))
            }
        }
    }

    func fetchConversationMessages(
        conversationId: String,
        clientToken: String,
        completion: @escaping (Result<ConversationMessagesResponse, Error>) -> Void
    ) {
        get(
            "/api/conversations/\(conversationId)/messages",
            headers: ["x-trix-client-token": clientToken]
        ) { result in
            switch result {
            case .success(let data):
                do {
                    let response = try JSONDecoder().decode(ConversationMessagesResponse.self, from: data)
                    completion(.success(response))
                } catch {
                    completion(.failure(error))
                }
            case .failure(let error):
                completion(.failure(error))
            }
        }
    }

    // MARK: - Private

    private var baseURL: String {
        if let overrideBaseURL, !overrideBaseURL.isEmpty {
            return normalizeBaseURL(overrideBaseURL)
        }
        let environment = ProcessInfo.processInfo.environment
        if let injectedURL = environment["TRIX_NATIVE_SERVICE_URL"] ?? environment["TRIX_TEST_SERVICE_URL"],
           !injectedURL.isEmpty {
            return normalizeBaseURL(injectedURL)
        }
        #if DEBUG
        let raw = UserDefaults.standard.string(forKey: "clawbot.channel.url") ?? ""
        return raw.isEmpty ? "https://trix.love" : normalizeBaseURL(raw)
        #else
        return "https://trix.love"
        #endif
    }

    private func normalizeBaseURL(_ value: String) -> String {
        var result = value
        if result.hasPrefix("ws://") {
            result = result.replacingOccurrences(of: "ws://", with: "http://")
        } else if result.hasPrefix("wss://") {
            result = result.replacingOccurrences(of: "wss://", with: "https://")
        }
        return result
    }

    private func post(_ path: String, body: [String: Any], headers: [String: String] = [:], completion: @escaping (Result<Data, Error>) -> Void) {
        guard let url = URL(string: baseURL + path) else {
            completion(.failure(ClawbotError.invalidResponse))
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }

        do {
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        } catch {
            completion(.failure(error))
            return
        }

        queue.async { [session, request] in
            session.dataTask(with: request) { data, response, error in
                if let error = error {
                    completion(.failure(error))
                    return
                }
                if let httpResponse = response as? HTTPURLResponse, httpResponse.statusCode >= 400 {
                    completion(.failure(ClawbotError.messageFailed("HTTP \(httpResponse.statusCode)")))
                } else if let data = data {
                    completion(.success(data))
                } else {
                    completion(.failure(ClawbotError.invalidResponse))
                }
            }.resume()
        }
    }

    private func get(_ path: String, headers: [String: String] = [:], completion: @escaping (Result<Data, Error>) -> Void) {
        guard let url = URL(string: baseURL + path) else {
            completion(.failure(ClawbotError.invalidResponse))
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }

        queue.async { [session, request] in
            session.dataTask(with: request) { data, response, error in
                if let error = error {
                    completion(.failure(error))
                    return
                }
                if let httpResponse = response as? HTTPURLResponse, httpResponse.statusCode >= 400 {
                    completion(.failure(ClawbotError.messageFailed("HTTP \(httpResponse.statusCode)")))
                } else if let data = data {
                    completion(.success(data))
                } else {
                    completion(.failure(ClawbotError.invalidResponse))
                }
            }.resume()
        }
    }

    private func authHeaders() -> [String: String] {
        guard let accessToken = KeychainManager.shared.getAccessToken(), !accessToken.isEmpty else {
            return [:]
        }
        return ["Authorization": "Bearer \(accessToken)"]
    }

    private func delete(_ path: String, headers: [String: String] = [:], completion: @escaping (Result<Void, Error>) -> Void) {
        guard let url = URL(string: baseURL + path) else {
            completion(.failure(ClawbotError.invalidResponse))
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "DELETE"
        for (key, value) in headers {
            request.setValue(value, forHTTPHeaderField: key)
        }

        queue.async { [session, request] in
            session.dataTask(with: request) { _, _, error in
                if let error = error {
                    completion(.failure(error))
                } else {
                    completion(.success(()))
                }
            }.resume()
        }
    }

    func studyRooms(userID: String, conversationID: String, clientToken: String) -> ClawbotRoomAPI {
        ClawbotRoomAPI(baseURL: baseURL, conversationID: conversationID,
                        clientToken: clientToken, userID: userID, session: session)
    }
}

// MARK: - API Response Models

/// 配对响应
struct PairingClaimResponse: Codable {
    let accountId: String?
    let conversationId: String
    let clientToken: String
    let peerId: String?
    let websocketUrl: String?
    let wsUrl: String?
    let uploadUrl: String?
    let messagesUrl: String?
    let serverUrl: String?
    let pairing: PairingRecord?
    let agentOnline: Bool?

    var resolvedWebSocketURL: String {
        websocketUrl ?? wsUrl ?? ""
    }
}

/// 配对记录
struct PairingRecord: Codable {
    let pairedAt: Int?
    let pairedClientId: String?
    let pairedDeviceName: String?
}

/// 媒体上传响应
struct MediaUploadResponse: Codable {
    struct Attachment: Codable {
        let id: String
        let publicUrl: String?
        let mimeType: String
        let sizeBytes: Int?
    }

    let attachment: Attachment

    var id: String { attachment.id }
    var url: String { attachment.publicUrl ?? "" }
    var mimeType: String { attachment.mimeType }
    var size: Int? { attachment.sizeBytes }
}

// MARK: - Types

/// 连接状态
enum ClawbotConnectionState: Equatable {
    case disconnected
    case connecting
    case connected
    case reconnecting(attempt: Int)
    case error(String)
}

/// 配对状态
struct ClawbotPairingStatus: Equatable {
    let paired: Bool
    let deviceId: String?
    let deviceName: String?
    let botOnline: Bool?
    let pairedAt: String?
}

/// Bot 连接状态
enum BotConnectionState: String {
    case online
    case offline
    case connecting
    case unknown
}

/// Bot 行为状态
enum BotBehaviorState: String {
    case idle
    case thinking
    case speaking
}

/// 消息发送状态
enum MessageSendStatus: String {
    case pending
    case sent
    case failed
}

// MARK: - Protocol

protocol ClawbotChannelServiceProtocol: ObservableObject {
    var connectionState: ClawbotConnectionState { get }
    var isConnected: Bool { get }
    var isPaired: Bool { get }
    var isBotOnline: Bool { get }
    var botConnectionState: BotConnectionState { get }
    var botBehaviorState: BotBehaviorState { get }
    var botState: BotBehaviorState { get }
    var messages: [ClawbotMessage] { get }
    var lastMessage: ClawbotMessage? { get }
    var deviceId: String? { get }

    // Publishers for Combine bindings
    var connectionStatePublisher: AnyPublisher<ClawbotConnectionState, Never> { get }
    var lastMessagePublisher: AnyPublisher<ClawbotMessage?, Never> { get }
    var botStatePublisher: AnyPublisher<BotBehaviorState, Never> { get }

    // TTS
    var ttsEnabled: Bool { get set }
    var ttsLanguage: TTSLanguage { get set }

    // Connection
    func connect() async throws
    func disconnect()

    // Pairing
    func checkPairingStatus() async throws -> ClawbotPairingStatus
    func pairWithCode(_ code: String) async throws -> Bool
    func pairWithQR(_ qrData: String) async throws -> Bool
    func unpair()

    // Messages
    func sendMessage(_ content: String, contentType: ClawbotMessageContentType, mediaUrl: String?, mediaMimeType: String?, mediaData: Data?, mediaFileName: String?) async throws
    func sendMessageWithCallback(_ content: String, contentType: ClawbotMessageContentType, mediaUrl: String?, mediaMimeType: String?, mediaData: Data?, mediaFileName: String?, completion: @escaping (Result<String, Error>) -> Void) async throws

    // Study Room
    var studyRoomStatePublisher: AnyPublisher<StudyRoomState?, Never> { get }
    func listStudyRooms() async throws -> [StudyRoomState]
    func getStudyRoom(roomCode: String) async throws -> StudyRoomState
    func hostActionStudyRoom(roomCode: String, action: StudyRoomHostAction, durationMinutes: Int?) async throws -> StudyRoomState
    func createStudyRoom(displayName: String, avatarUrl: String?, maxMembers: Int?) async throws -> StudyRoomState
    func joinStudyRoom(roomCode: String, displayName: String, avatarUrl: String?) async throws -> StudyRoomState
    func leaveStudyRoom(roomCode: String?) async throws
    func hostActionStudyRoom(roomCode: String, action: StudyRoomHostAction) async throws -> StudyRoomState
}

// Legacy adapters do not expose room discovery or a live feed.
extension ClawbotChannelServiceProtocol {
    var studyRoomStatePublisher: AnyPublisher<StudyRoomState?, Never> {
        Empty(completeImmediately: false).eraseToAnyPublisher()
    }

    func listStudyRooms() async throws -> [StudyRoomState] { throw ClawbotError.notConnected }
    func getStudyRoom(roomCode: String) async throws -> StudyRoomState { throw ClawbotError.notConnected }
    func hostActionStudyRoom(roomCode: String, action: StudyRoomHostAction, durationMinutes: Int?) async throws -> StudyRoomState {
        try await hostActionStudyRoom(roomCode: roomCode, action: action)
    }
}

struct ClawbotStudyRoomState: Codable {
    let roomCode: String
    let roomName: String
    let hostId: String
    let hostName: String
    let participants: [StudyRoomParticipant]
    let status: String
    let createdAt: Date?

    struct StudyRoomParticipant: Codable {
        let userId: String
        let displayName: String
        let avatarUrl: String?
        let isHost: Bool
        let joinedAt: Date?
    }
}

// MARK: - Service Implementation

final class ClawbotChannelService: ObservableObject, ClawbotChannelServiceProtocol, @unchecked Sendable {

    // MARK: - Singleton

    static let shared = ClawbotChannelService()

    // MARK: - Published Properties

    @Published private(set) var connectionState: ClawbotConnectionState = .disconnected
    @Published private(set) var isPaired: Bool = false
    @Published private(set) var messages: [ClawbotMessage] = []
    @Published private(set) var lastMessage: ClawbotMessage?
    @Published private(set) var botBehaviorState: BotBehaviorState = .idle
    @Published private(set) var botConnectionState: BotConnectionState = .unknown
    @Published private(set) var isBotOnline: Bool = false
    @Published private(set) var currentStudyRoomState: StudyRoomState?
    @Published private(set) var pendingMessages: [String: MessageSendStatus] = [:]

    /// Backward compatible botState
    @Published private(set) var botState: BotBehaviorState = .idle

    // MARK: - Private Properties

    // 原生 WebSocket 客户端
    private let wsClient = NativeWebSocketClient()
    private let httpClient = ChannelHTTPClient()

    // 会话信息 (从配对响应获取)
    private var conversationId: String?
    private var clientToken: String?
    private var websocketUrl: String?
    private var serverUrl: String?
    private var accountId: String?
    private var userId: String?
    private var pairedAppUserId: String?
    private(set) var deviceId: String?

    // Reconnect
    private var reconnectAttempts: Int = 0
    private let maxReconnectAttempts: Int = 10

    // Heartbeat
    private var heartbeatTimer: Timer?
    private let heartbeatInterval: TimeInterval = 30
    private var isConnectionActive: Bool = false

    private var transcript = ClawbotTranscript()
    private var isTtsSpeaking = false
    private var reconnectTask: Task<Void, Never>?
    private var speechTask: Task<Void, Never>?
    private var socketRevision = UUID()
    private var pairingAttempt = UUID()

    // Event handlers storage
    private var eventHandlers: [String: [(Any) -> Void]] = [:]
    private let handlerLock = NSLock()
    private var cancellables = Set<AnyCancellable>()

    // TTS
    @Published var ttsEnabled: Bool = true
    @Published var ttsLanguage: TTSLanguage = .chinese

    // MARK: - Protocol Publishers

    private var channelRevision = UUID()
    private var roomSession = ClawbotRoomSession()

    var studyRoomStatePublisher: AnyPublisher<StudyRoomState?, Never> {
        $currentStudyRoomState.eraseToAnyPublisher()
    }

    var connectionStatePublisher: AnyPublisher<ClawbotConnectionState, Never> {
        $connectionState.eraseToAnyPublisher()
    }

    var lastMessagePublisher: AnyPublisher<ClawbotMessage?, Never> {
        $lastMessage.eraseToAnyPublisher()
    }

    var botStatePublisher: AnyPublisher<BotBehaviorState, Never> {
        $botState.eraseToAnyPublisher()
    }

    // MARK: - Configuration

    private let channelURLDefaultsKey = "clawbot.channel.url"
    private let debugChannelUserIdDefaultsKey = "clawbot.channel.debugUserId"

    private var baseURL: String {
        #if DEBUG
        let defaults = UserDefaults.standard
        let raw = defaults.string(forKey: channelURLDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return raw.isEmpty ? "https://trix.love" : normalizeBaseURL(raw)
        #else
        return "https://trix.love"
        #endif
    }

    private var wsURL: String {
        #if DEBUG
        let raw = baseURL
        if raw.hasPrefix("https://") {
            return raw.replacingOccurrences(of: "https://", with: "wss://") + "/ws"
        } else {
            return raw.replacingOccurrences(of: "http://", with: "ws://") + "/ws"
        }
        #else
        return "wss://trix.love/ws"
        #endif
    }

    private func normalizeBaseURL(_ value: String) -> String {
        var result = value
        if result.hasPrefix("ws://") {
            result = result.replacingOccurrences(of: "ws://", with: "http://")
        } else if result.hasPrefix("wss://") {
            result = result.replacingOccurrences(of: "wss://", with: "https://")
        }
        return result
    }

    // MARK: - Initialization

    private init() {
        deviceId = getOrCreateDeviceId()
        loadPersistedState()
        setupWebSocketHandler()
        Task { @MainActor [weak self] in
            self?.observeTtsState()
        }
    }

    // MARK: - Computed Properties

    var isConnected: Bool {
        if case .connected = connectionState {
            return true
        }
        return false
    }

    // MARK: - Public Methods

    @MainActor
    func connect() async throws {
        let revision = channelRevision
        guard let resolved = await resolveChannelUserId() else {
            if revision == channelRevision {
                stopChannel()
                messages = []
                transcript = ClawbotTranscript()
                lastMessage = nil
            }
            throw ClawbotError.userNotLoggedIn
        }
        guard revision == channelRevision else { throw CancellationError() }
        if let previous = pairedAppUserId ?? userId, !previous.isEmpty, previous != resolved {
            forgetPairing()
        }
        userId = resolved
        switch connectionState {
        case .connected where isConnectionActive, .connecting, .reconnecting: return
        default: break
        }
        connectionState = .connecting
        if let conversationId, let clientToken, let websocketUrl {
            openSocket(wsUrl: websocketUrl, conversationId: conversationId, token: clientToken)
        } else {
            await restorePairingSessionIfNeeded(for: resolved)
        }
    }

    func disconnect() {
        if Thread.isMainThread { stopChannel() }
        else { DispatchQueue.main.async { self.stopChannel() } }
    }

    private func stopChannel() {
        channelRevision = UUID()
        socketRevision = UUID()
        pairingAttempt = UUID()
        reconnectTask?.cancel()
        speechTask?.cancel()
        stopHeartbeat()
        wsClient.disconnect()
        reconnectAttempts = 0
        connectionState = .disconnected
        botConnectionState = .unknown
        isBotOnline = false
        isConnectionActive = false
        pendingMessages.removeAll()
        transcript.resetPending()
        roomSession = ClawbotRoomSession()
        currentStudyRoomState = nil
        setBotBehaviorState(.idle)
    }

    private func forgetPairing() {
        stopChannel()
        clearPersistedPairingState()
        conversationId = nil
        clientToken = nil
        websocketUrl = nil
        serverUrl = nil
        accountId = nil
        userId = nil
        pairedAppUserId = nil
        httpClient.overrideBaseURL = nil
        isPaired = false
        transcript = ClawbotTranscript()
        messages = []
        lastMessage = nil
    }

    // MARK: - Pairing

    /// 检查配对状态 - 从本地存储判断
    /// 服务器没有状态查询端点，配对状态通过 WebSocket 连接状态和本地存储判断
    func checkPairingStatus() async throws -> ClawbotPairingStatus {
        // 从本地 Keychain 获取配对信息
        if let storedDeviceId = try? KeychainManager.shared.getPairedDeviceId(),
           let storedDeviceName = try? KeychainManager.shared.getPairedDeviceName() {
            return ClawbotPairingStatus(
                paired: isPaired,
                deviceId: storedDeviceId,
                deviceName: storedDeviceName,
                botOnline: isBotOnline,
                pairedAt: nil  // 配对时间未存储，可扩展
            )
        }

        return ClawbotPairingStatus(
            paired: isPaired,
            deviceId: deviceId,
            deviceName: nil,
            botOnline: isBotOnline,
            pairedAt: nil
        )
    }

    /// 获取设备名称
    private var deviceName: String {
        #if os(iOS)
        return UIDevice.current.name
        #else
        return "TRIX Device"
        #endif
    }

    func pairWithCode(_ code: String) async throws -> Bool {
        let normalized = code.trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
        guard normalized.count == 6 else { throw ClawbotError.invalidResponse }
        return try await claim(normalized, account: nil, secret: nil, server: nil)
    }

    /// 解析二维码/链接数据
    /// 支持格式:
    /// 1. URL: https://trix.love/pair?code=ABC123&secret=xxx
    /// 2. JSON: { "claimUrl": "..."} / { "url": "..."} / { "code": "ABC123", "secret": "xxx", "serverUrl": "https://..." }
    /// 3. 纯配对码: ABC123
    /// 4. code:secret 格式: ABC123:xxx
    private func parseQRData(_ raw: String) -> (code: String, secret: String?, serverUrl: String?, accountId: String?)? {
        let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !normalized.isEmpty else { return nil }

        // 1. 尝试解析为 URL
        if normalized.hasPrefix("http://") || normalized.hasPrefix("https://") {
            guard let url = URL(string: normalized),
                  let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
                return nil
            }

            let code = (components.queryItems?.first(where: { $0.name == "code" })?.value ?? "").uppercased()
            let secret = components.queryItems?.first(where: { $0.name == "secret" })?.value
            let accountId = components.queryItems?.first(where: { $0.name == "accountId" })?.value
            let serverUrl = "\(url.scheme ?? "http")://\(url.host ?? "")\(url.port.map { ":\($0)" } ?? "")"

            if !code.isEmpty {
                return (code, secret, serverUrl, accountId)
            }
        }

        // 2. 尝试解析为 JSON
        if let data = normalized.data(using: .utf8),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            if let claimUrl = json["claimUrl"] as? String {
                return parseQRData(claimUrl)
            }
            if let url = json["url"] as? String {
                return parseQRData(url)
            }

            let code = (json["code"] as? String ?? "").uppercased()
            let secret = json["secret"] as? String
            let serverUrl = json["serverUrl"] as? String
            let accountId = json["accountId"] as? String

            if !code.isEmpty {
                return (code, secret, serverUrl, accountId)
            }
        }

        // 3. 尝试 code:secret 格式
        if normalized.contains(":") {
            let parts = normalized.split(separator: ":", maxSplits: 1)
            if parts.count == 2 {
                let code = String(parts[0]).uppercased()
                let secret = String(parts[1])
                if !code.isEmpty && code.count >= 6 {
                    return (code, secret, nil, nil)
                }
            }
        }

        // 4. 纯配对码 (6-8位字母数字)
        let pureCode = normalized.uppercased()
        if pureCode.count == 6 && pureCode.allSatisfy({ $0.isLetter || $0.isNumber }) {
            return (pureCode, nil, nil, nil)
        }

        return nil
    }

    func pairWithQR(_ qrData: String) async throws -> Bool {
        guard let parsed = parseQRData(qrData) else { throw ClawbotError.invalidResponse }
        return try await claim(parsed.code, account: parsed.accountId, secret: parsed.secret, server: parsed.serverUrl)
    }

    @MainActor
    private func claim(_ code: String, account: String?, secret: String?, server: String?) async throws -> Bool {
        let attempt = UUID()
        pairingAttempt = attempt
        guard let resolved = await resolveChannelUserId() else { throw ClawbotError.userNotLoggedIn }
        guard pairingAttempt == attempt else { throw CancellationError() }
        // A failed scan must leave the old channel's HTTP base URL untouched.
        let client = ChannelHTTPClient()
        client.overrideBaseURL = server.map(normalizeBaseURL) ?? httpClient.overrideBaseURL
        let id = deviceId ?? getOrCreateDeviceId()
        let response: PairingClaimResponse = try await withCheckedThrowingContinuation { continuation in
            client.claimPairing(code: code, clientId: id, deviceName: deviceName, accountId: account, secret: secret) {
                continuation.resume(with: $0)
            }
        }
        guard await resolveChannelUserId() == resolved, pairingAttempt == attempt else { throw CancellationError() }
        deviceId = response.pairing?.pairedClientId ?? id
        applyPairing(response, user: resolved, fallbackServer: client.overrideBaseURL)
        return true
    }

    func unpair() {
        if Thread.isMainThread { removePairing() }
        else { DispatchQueue.main.async { self.removePairing() } }
    }

    private func removePairing() {
        if let deviceId, let clientToken {
            httpClient.unpair(clientId: deviceId, clientToken: clientToken) { _ in }
        }
        forgetPairing()
        deviceId = nil
    }

    // MARK: - Messages

    func sendMessage(
        _ content: String,
        contentType: ClawbotMessageContentType = .text,
        mediaUrl: String? = nil,
        mediaMimeType: String? = nil,
        mediaData: Data? = nil,
        mediaFileName: String? = nil
    ) async throws {
        _ = try await transmit(content, contentType, mediaUrl, mediaMimeType, mediaData, mediaFileName)
    }

    @MainActor
    func sendMessageWithCallback(
        _ content: String,
        contentType: ClawbotMessageContentType = .text,
        mediaUrl: String? = nil,
        mediaMimeType: String? = nil,
        mediaData: Data? = nil,
        mediaFileName: String? = nil,
        completion: @escaping (Result<String, Error>) -> Void
    ) async throws {
        do {
            let id = try await transmit(content, contentType, mediaUrl, mediaMimeType, mediaData, mediaFileName)
            completion(.success(id))
        } catch {
            completion(.failure(error))
            throw error
        }
    }

    @MainActor
    private func transmit(_ content: String, _ type: ClawbotMessageContentType, _ mediaURL: String?,
                          _ mime: String?, _ data: Data?, _ name: String?) async throws -> String {
        let revision = channelRevision
        guard let conversationId, let clientToken else { throw ClawbotError.notPaired }
        guard let resolved = await resolveChannelUserId(), resolved == (pairedAppUserId ?? userId),
              revision == channelRevision else { throw ClawbotError.notPaired }
        let uploads = try await uploadAttachmentIdsIfNeeded(
            mediaData: data, mediaMimeType: mime, mediaFileName: name,
            conversationId: conversationId, clientToken: clientToken
        )
        try Task.checkCancellation()
        guard revision == channelRevision else { throw CancellationError() }
        let local = generateMessageId()
        // Retain a short status history. A missing bot reply must not leave
        // the whole interface in the thinking state indefinitely.
        let generation = channelRevision
        DispatchQueue.main.asyncAfter(deadline: .now() + 120) { [weak self] in
            guard let self, self.channelRevision == generation else { return }
            self.pendingMessages.removeValue(forKey: local)
            self.transcript.cancel(local)
            self.syncBotBehaviorState()
        }
        pendingMessages[local] = .pending
        transcript.begin(local)
        syncBotBehaviorState()
        do {
            let response: MessageResponse = try await withCheckedThrowingContinuation { continuation in
                httpClient.sendMessage(conversationId: conversationId, clientToken: clientToken,
                                       text: content, uploadedAttachmentIds: uploads, localId: local) {
                    continuation.resume(with: $0)
                }
            }
            guard revision == channelRevision else { throw CancellationError() }
            let id = response.messageId ?? local
            pendingMessages[local] = .sent
            transcript.acknowledge(localID: local, placeholder: ClawbotMessage(
                id: id, content: content, contentType: uploads.isEmpty ? .text : type,
                mediaUrl: mediaURL, mediaMimeType: mime, timestamp: Date(), sender: .user
            ))
            messages = transcript.messages
            syncBotBehaviorState()
            return id
        } catch {
            guard revision == channelRevision else { throw CancellationError() }
            pendingMessages[local] = .failed
            transcript.cancel(local)
            syncBotBehaviorState()
            throw error
        }
    }

    // MARK: - Study Room (HTTP API)

    @MainActor
    private func roomAPI() async throws -> ClawbotRoomAPI {
        let revision = channelRevision
        guard let id = await resolveChannelUserId() else { throw ClawbotError.userNotLoggedIn }
        guard channelRevision == revision, let conversationId, let clientToken,
              pairedAppUserId == id || (pairedAppUserId == nil && userId == id) else {
            throw ClawbotError.notPaired
        }
        return httpClient.studyRooms(userID: id, conversationID: conversationId, clientToken: clientToken)
    }

    @MainActor
    func listStudyRooms() async throws -> [StudyRoomState] {
        let revision = channelRevision
        let rooms = try await roomAPI().list()
        guard revision == channelRevision else { throw CancellationError() }
        return rooms
    }

    @MainActor
    func getStudyRoom(roomCode: String) async throws -> StudyRoomState {
        let revision = channelRevision
        let room = try await roomAPI().fetch(roomCode)
        guard revision == channelRevision else { throw CancellationError() }
        if let live = currentStudyRoomState, live.roomCode == room.roomCode, live.version > room.version {
            return live
        }
        return room
    }

    func createStudyRoom(displayName: String, avatarUrl: String? = nil, maxMembers: Int? = nil) async throws -> StudyRoomState {
        try await enterRoom(nil, displayName: displayName, avatarUrl: avatarUrl, maxMembers: maxMembers)
    }

    func joinStudyRoom(roomCode: String, displayName: String, avatarUrl: String? = nil) async throws -> StudyRoomState {
        guard let code = StudyRoomCode.normalized(roomCode) else { throw ClawbotError.invalidResponse }
        return try await enterRoom(code, displayName: displayName, avatarUrl: avatarUrl, maxMembers: nil)
    }

    @MainActor
    private func enterRoom(_ code: String?, displayName: String, avatarUrl: String?, maxMembers: Int?) async throws -> StudyRoomState {
        let api = try await roomAPI()
        let ticket = roomSession.beginEntry(code: code)
        defer {
            roomSession.cancelEntry(ticket)
            if ticket == roomSession.revision { currentStudyRoomState = roomSession.current }
        }
        let room = try await api.enter(code: code, displayName: displayName, avatarUrl: avatarUrl, maxMembers: maxMembers)
        return try roomSession.completeEntry(ticket, room: room, userID: api.userID)
    }

    @MainActor
    func leaveStudyRoom(roomCode: String?) async throws {
        let api = try await roomAPI()
        guard let code = StudyRoomCode.normalized(roomCode ?? currentStudyRoomState?.roomCode ?? "") else {
            throw ClawbotError.invalidResponse
        }
        let ticket = roomSession.revision
        try await api.leave(code)
        guard roomSession.revision == ticket else { throw CancellationError() }
        roomSession.leave(code, ticket: ticket)
        currentStudyRoomState = roomSession.current
    }

    func hostActionStudyRoom(roomCode: String, action: StudyRoomHostAction) async throws -> StudyRoomState {
        try await hostActionStudyRoom(roomCode: roomCode, action: action, durationMinutes: nil)
    }

    @MainActor
    func hostActionStudyRoom(roomCode: String, action: StudyRoomHostAction, durationMinutes: Int?) async throws -> StudyRoomState {
        let api = try await roomAPI()
        guard let code = StudyRoomCode.normalized(roomCode), code == currentStudyRoomState?.roomCode else {
            throw ClawbotError.notConnected
        }
        let ticket = roomSession.revision
        let room = try await api.act(code, action: action, durationMinutes: durationMinutes)
        let updated = try roomSession.completeAction(room, ticket: ticket, userID: api.userID)
        currentStudyRoomState = updated
        return updated
    }

    // MARK: - Private Methods

    private func applyPairing(_ response: PairingClaimResponse, user: String, fallbackServer: String?) {
        stopChannel()
        if conversationId != response.conversationId || pairedAppUserId != user {
            transcript = ClawbotTranscript()
            messages = []
            lastMessage = nil
        }
        userId = user
        accountId = response.accountId ?? "default"
        conversationId = response.conversationId
        clientToken = response.clientToken
        serverUrl = response.serverUrl ?? fallbackServer
        websocketUrl = response.resolvedWebSocketURL.isEmpty ? fallbackSocketURL : response.resolvedWebSocketURL
        pairedAppUserId = user
        httpClient.overrideBaseURL = serverUrl
        isPaired = true
        deviceId = response.pairing?.pairedClientId ?? deviceId
        isBotOnline = response.agentOnline ?? false
        botConnectionState = isBotOnline ? .online : .offline
        persistPairingState()
        openSocket(wsUrl: websocketUrl ?? wsURL, conversationId: response.conversationId, token: response.clientToken)
    }

    private var fallbackSocketURL: String {
        guard let serverUrl, var components = URLComponents(string: serverUrl) else { return wsURL }
        switch components.scheme {
        case "https": components.scheme = "wss"
        case "http": components.scheme = "ws"
        default: return wsURL
        }
        return components.string ?? wsURL
    }

    private func openSocket(wsUrl: String, conversationId: String, token: String) {
        guard let url = URL(string: buildWebSocketURL(base: wsUrl, conversationId: conversationId)) else {
            connectionState = .error("Invalid WebSocket URL")
            return
        }
        socketRevision = UUID()
        connectionState = .connecting
        wsClient.connect(to: url, protocols: buildWebSocketProtocols(token: token))
    }

    /// 构建用户 WebSocket URL，敏感 token 通过子协议传输
    private func buildWebSocketURL(base: String, conversationId: String) -> String {
        guard var components = URLComponents(string: base) else {
            return base
        }

        if !components.path.contains("/ws") {
            if components.path.hasSuffix("/") {
                components.path += "ws"
            } else {
                components.path += "/ws"
            }
        }

        let clientId = self.deviceId ?? getOrCreateDeviceId()
        var queryItems = components.queryItems ?? []
        queryItems.removeAll { item in
            item.name == "role" || item.name == "conversationId" || item.name == "clientId" || item.name == "clientToken"
        }
        queryItems.append(URLQueryItem(name: "role", value: "user"))
        queryItems.append(URLQueryItem(name: "conversationId", value: conversationId))
        queryItems.append(URLQueryItem(name: "clientId", value: clientId))
        components.queryItems = queryItems

        return components.string ?? base
    }

    private func buildWebSocketProtocols(token: String) -> [String] {
        [userWebSocketProtocol, encodeWebSocketProtocolToken(token)]
    }

    private func encodeWebSocketProtocolToken(_ token: String) -> String {
        let base64 = Data(token.utf8).base64EncodedString()
        let base64Url = base64
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
        return "\(userWebSocketTokenProtocolPrefix)\(base64Url)"
    }

    /// 设置 WebSocket 消息处理器
    private func setupWebSocketHandler() {
        wsClient.setMessageHandler { [weak self] event in
            self?.handleWebSocketEvent(event)
        }
    }

    /// 处理 WebSocket 事件
    private func handleWebSocketEvent(_ event: NativeWebSocketClient.Event) {
        switch event {
        case .connected:
            connectionState = .connected
            reconnectAttempts = 0
            botConnectionState = .connecting
            startHeartbeat()
            refreshConversationHistory()
        case .disconnected:
            socketRevision = UUID()
            stopHeartbeat()
            isConnectionActive = false
            isBotOnline = false
            botConnectionState = .offline
            guard reconnectAttempts < maxReconnectAttempts else {
                connectionState = .disconnected
                return
            }
            reconnectAttempts += 1
            connectionState = .reconnecting(attempt: reconnectAttempts)
            let revision = socketRevision
            reconnectTask?.cancel()
            reconnectTask = Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 2_000_000_000)
                guard let self, !Task.isCancelled, self.socketRevision == revision,
                      let url = self.websocketUrl, let id = self.conversationId, let token = self.clientToken else { return }
                self.openSocket(wsUrl: url, conversationId: id, token: token)
            }
        case .message(let data):
            handleMessageData(data)
        }
    }

    /// 处理收到的消息数据
    private func handleMessageData(_ data: Data) {
        // 解析 JSON envelope: { type: string, payload: any }
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let eventType = json["type"] as? String else {
            NSLog("[TRIX-UI] ws message parse failed bytes=%{public}d", data.count)
            return
        }

        NSLog("[TRIX-UI] ws event type=%{public}@ bytes=%{public}d", eventType, data.count)
        let payload = json["payload"] as? [String: Any] ?? [:]

        switch eventType {
        case "connected":
            handleConnectedEvent(payload)

        case "agent.status":
            handleAgentStatusEvent(payload)

        case "message.created":
            handleMessageCreatedEvent(payload)

        case "study_room_state":
            handleStudyRoomStateEvent(payload)

        case "pong":
            isConnectionActive = true
            SecureLogger.shared.debug("[ClawbotChannel] Pong received")

        default:
            SecureLogger.shared.debug("[ClawbotChannel] Unknown event type: \(eventType)")
        }
    }

    /// 处理 connected 事件
    private func handleConnectedEvent(_ payload: [String: Any]) {
        guard let online = payload["agentOnline"] as? Bool else { return }
        isBotOnline = online
        botConnectionState = online ? .online : .offline
    }

    private func handleAgentStatusEvent(_ payload: [String: Any]) {
        guard let online = payload["online"] as? Bool else { return }
        isBotOnline = online
        botConnectionState = online ? .online : .offline
    }

    private func handleMessageCreatedEvent(_ payload: [String: Any]) {
        guard let conversationId else { return }
        let reply = transcript.receive(payload, conversationID: conversationId, deviceID: deviceId)
        messages = transcript.messages
        syncBotBehaviorState()
        guard let reply else { return }
        lastMessage = reply
        guard ttsEnabled, !reply.content.isEmpty else { return }
        let revision = channelRevision
        speechTask?.cancel()
        speechTask = Task { @MainActor [weak self] in
            guard let self, self.channelRevision == revision, !Task.isCancelled else { return }
            await self.speakBotMessage(reply.content)
        }
    }

    @MainActor
    private func observeTtsState() {
        TTSService.shared.$isSpeaking
            .receive(on: DispatchQueue.main)
            .sink { [weak self] isSpeaking in
                self?.isTtsSpeaking = isSpeaking
                self?.syncBotBehaviorState()
            }
            .store(in: &cancellables)
    }

    private func syncBotBehaviorState() {
        if isTtsSpeaking {
            setBotBehaviorState(.speaking)
            return
        }

        if !transcript.pending.isEmpty {
            setBotBehaviorState(.thinking)
            return
        }

        setBotBehaviorState(.idle)
    }

    private func uploadAttachmentIdsIfNeeded(
        mediaData: Data?,
        mediaMimeType: String?,
        mediaFileName: String?,
        conversationId: String,
        clientToken: String
    ) async throws -> [String] {
        guard let mediaData, !mediaData.isEmpty else {
            return []
        }

        let fileName = mediaFileName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? mediaFileName!
            : "attachment-\(Int(Date().timeIntervalSince1970)).jpg"
        let mimeType = mediaMimeType?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
            ? mediaMimeType!
            : "image/jpeg"

        return try await withCheckedThrowingContinuation { continuation in
            httpClient.uploadMedia(
                data: mediaData,
                mimeType: mimeType,
                filename: fileName,
                conversationId: conversationId,
                clientToken: clientToken
            ) { result in
                switch result {
                case .success(let response):
                    continuation.resume(returning: [response.id])
                case .failure(let error):
                    continuation.resume(throwing: ClawbotError.messageFailed(error.localizedDescription))
                }
            }
        }
    }

    @MainActor
    private func restorePairingSessionIfNeeded(for userID: String) async {
        let attempt = UUID()
        pairingAttempt = attempt
        let result: Result<PairingClaimResponse, Error> = await withCheckedContinuation { continuation in
            httpClient.restorePairingSession(accountId: accountId ?? "default",
                clientId: deviceId ?? getOrCreateDeviceId(), deviceName: deviceName) {
                continuation.resume(returning: $0)
            }
        }
        guard await resolveChannelUserId() == userID, pairingAttempt == attempt else { return }
        switch result {
        case .success(let response):
            applyPairing(response, user: userID, fallbackServer: serverUrl)
        case .failure:
            connectionState = .disconnected
        }
    }

    /// Helper method to set bot behavior state and sync with backward compatible botState
    private func setBotBehaviorState(_ state: BotBehaviorState) {
        botBehaviorState = state
        botState = state
    }

    private func refreshConversationHistory() {
        guard let conversationId, let clientToken else { return }
        let revision = socketRevision
        httpClient.fetchConversationMessages(conversationId: conversationId, clientToken: clientToken) { [weak self] result in
            DispatchQueue.main.async {
                guard let self, self.socketRevision == revision, case .success(let history) = result else { return }
                self.transcript.mergeHistory(history.messages, conversationID: conversationId, deviceID: self.deviceId)
                self.messages = self.transcript.messages
                self.syncBotBehaviorState()
            }
        }
    }

    // MARK: - Study Room Helpers

    private func handleStudyRoomStateEvent(_ payload: [String: Any]) {
        guard let id = pairedAppUserId ?? userId,
              let data = try? JSONSerialization.data(withJSONObject: payload),
              let event = try? JSONDecoder().decode(StudyRoomStateEvent.self, from: data) else { return }
        if roomSession.receive(event, userID: id) {
            currentStudyRoomState = roomSession.current
        }
    }

    private func getOrCreateDeviceId() -> String {
        let key = "clawbot_channel_device_id"

        // 尝试从 Keychain 读取
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne
        ]

        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)

        if status == errSecSuccess, let data = item as? Data,
           let deviceId = String(data: data, encoding: .utf8) {
            return deviceId
        }

        // 创建新的设备 ID
        let newId = "app_\(generateSecureRandomString(9))_\(Int(Date().timeIntervalSince1970))"

        // 存储到 Keychain
        let addQuery: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrAccount as String: key,
            kSecValueData as String: newId.data(using: .utf8)!
        ]

        SecItemDelete(query as CFDictionary)
        SecItemAdd(addQuery as CFDictionary, nil)

        return newId
    }

    private func generateSecureRandomString(_ length: Int) -> String {
        var randomBytes = [UInt8](repeating: 0, count: length)
        let status = SecRandomCopyBytes(kSecRandomDefault, length, &randomBytes)

        guard status == errSecSuccess else {
            let uuid = UUID().uuidString.replacingOccurrences(of: "-", with: "")
            return String(uuid.prefix(length))
        }

        return randomBytes.map { String(format: "%02x", $0) }.joined()
    }

    private func generateMessageId() -> String {
        return "\(Int(Date().timeIntervalSince1970 * 1000))-\(generateSecureRandomString(9))"
    }

    private func resolveChannelUserId() async -> String? {
        if let userId = await getSupabaseUserId() {
            return userId
        }

        #if DEBUG
        let fallbackFromDefaults = UserDefaults.standard
            .string(forKey: debugChannelUserIdDefaultsKey)?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if !fallbackFromDefaults.isEmpty {
            return fallbackFromDefaults
        }

        if let deviceId, !deviceId.isEmpty {
            return "debug-\(deviceId)"
        }
        #endif

        return nil
    }

    private func getSupabaseUserId() async -> String? {
        await MainActor.run {
            AuthService.shared.currentUser?.id
        }
    }

    @MainActor
    private func speakBotMessage(_ text: String) async {
        let ttsService = TTSService.shared

        await ttsService.stop()
        guard !Task.isCancelled else { return }
        await ttsService.setVoice(language: ttsLanguage)

        do {
            try Task.checkCancellation()
            try await ttsService.speak(text, language: ttsLanguage.rawValue)
        } catch {
            SecureLogger.shared.error("TTS Error: \(error.localizedDescription)")
        }
    }

    // MARK: - Persistence

    private func persistPairingState() {
        if let deviceId = deviceId {
            do {
                try KeychainManager.shared.savePairedDevice(deviceId: deviceId, deviceName: deviceName)
            } catch {
                SecureLogger.shared.error("Failed to save paired device to Keychain: \(error)")
            }
        }

        let resolvedAccountId = accountId ?? "default"
        persistSecureString(resolvedAccountId, forKey: pairingStateKey("active_account_id"))
        persistSecureString(userId, forKey: sessionKeychainKey("app_user_id", accountId: resolvedAccountId))
        persistSecureString(conversationId, forKey: sessionKeychainKey("conversation_id", accountId: resolvedAccountId))
        persistSecureString(websocketUrl, forKey: sessionKeychainKey("websocket_url", accountId: resolvedAccountId))
        persistSecureString(serverUrl, forKey: sessionKeychainKey("server_url", accountId: resolvedAccountId))
        persistSecureString(clientToken, forKey: sessionKeychainKey("client_token", accountId: resolvedAccountId))

        clearLegacyPairingDefaults(for: resolvedAccountId, defaults: UserDefaults.standard)
    }

    private func loadPersistedState() {
        let defaults = UserDefaults.standard
        if defaults.object(forKey: "clawbot_paired") != nil || defaults.string(forKey: "clawbot_device_id") != nil {
            _ = KeychainManager.shared.migratePairingDataFromUserDefaults()
        }
        isPaired = KeychainManager.shared.isDevicePaired()
        deviceId = KeychainManager.shared.getPairedDeviceId()
        let resolvedAccountId = loadSecureStringWithLegacyMigration(
            forKey: pairingStateKey("active_account_id"),
            legacyDefaultsKeys: ["clawbot_active_account_id", "clawbot_account_id"],
            defaults: defaults
        )
            ?? "default"
        accountId = resolvedAccountId
        pairedAppUserId = loadSecureStringWithLegacyMigration(
            forKey: sessionKeychainKey("app_user_id", accountId: resolvedAccountId),
            legacyDefaultsKeys: [
                sessionDefaultsKey("app_user_id", accountId: resolvedAccountId),
                "clawbot_app_user_id"
            ],
            defaults: defaults
        )
        conversationId = loadSecureStringWithLegacyMigration(
            forKey: sessionKeychainKey("conversation_id", accountId: resolvedAccountId),
            legacyDefaultsKeys: [
                sessionDefaultsKey("conversation_id", accountId: resolvedAccountId),
                "clawbot_conversation_id"
            ],
            defaults: defaults
        )
        clientToken = loadSecureStringWithLegacyMigration(
            forKey: sessionKeychainKey("client_token", accountId: resolvedAccountId),
            legacyDefaultsKeys: [
                sessionDefaultsKey("client_token", accountId: resolvedAccountId),
                "clawbot_client_token"
            ],
            defaults: defaults
        )
        websocketUrl = loadSecureStringWithLegacyMigration(
            forKey: sessionKeychainKey("websocket_url", accountId: resolvedAccountId),
            legacyDefaultsKeys: [
                sessionDefaultsKey("websocket_url", accountId: resolvedAccountId),
                "clawbot_websocket_url"
            ],
            defaults: defaults
        )
        serverUrl = loadSecureStringWithLegacyMigration(
            forKey: sessionKeychainKey("server_url", accountId: resolvedAccountId),
            legacyDefaultsKeys: [
                sessionDefaultsKey("server_url", accountId: resolvedAccountId),
                "clawbot_server_url"
            ],
            defaults: defaults
        )
        httpClient.overrideBaseURL = serverUrl
        clearLegacyPairingDefaults(for: resolvedAccountId, defaults: defaults)
    }

    private func clearPersistedState() {
        let defaults = UserDefaults.standard
        let resolvedAccountId = accountId
            ?? KeychainManager.shared.getString(forKey: pairingStateKey("active_account_id"))
            ?? defaults.string(forKey: "clawbot_active_account_id")
            ?? "default"
        try? KeychainManager.shared.removePairedDevice()
        removePersistedSessionState(for: resolvedAccountId)
        clearLegacyPairingDefaults(for: resolvedAccountId, defaults: defaults)
    }

    private func clearPersistedPairingState() {
        let defaults = UserDefaults.standard
        let resolvedAccountId = accountId
            ?? KeychainManager.shared.getString(forKey: pairingStateKey("active_account_id"))
            ?? defaults.string(forKey: "clawbot_active_account_id")
            ?? "default"
        removePersistedSessionState(for: resolvedAccountId)
        clearPersistedState()
    }

    private func persistSecureString(_ value: String?, forKey key: String) {
        let normalized = value?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if normalized.isEmpty {
            try? KeychainManager.shared.remove(forKey: key)
            return
        }

        do {
            try KeychainManager.shared.saveString(normalized, forKey: key)
        } catch {
            SecureLogger.shared.error("Failed to persist secure pairing state for key \(key): \(error.localizedDescription)")
        }
    }

    private func loadSecureStringWithLegacyMigration(
        forKey key: String,
        legacyDefaultsKeys: [String],
        defaults: UserDefaults
    ) -> String? {
        if let secureValue = KeychainManager.shared.getString(forKey: key), !secureValue.isEmpty {
            legacyDefaultsKeys.forEach { defaults.removeObject(forKey: $0) }
            return secureValue
        }

        for legacyKey in legacyDefaultsKeys {
            let legacyValue = defaults.string(forKey: legacyKey)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !legacyValue.isEmpty else {
                defaults.removeObject(forKey: legacyKey)
                continue
            }

            persistSecureString(legacyValue, forKey: key)
            legacyDefaultsKeys.forEach { defaults.removeObject(forKey: $0) }
            return legacyValue
        }

        return nil
    }

    private func clearLegacyPairingDefaults(for accountId: String, defaults: UserDefaults) {
        [
            "clawbot_paired",
            "clawbot_device_id",
            "clawbot_conversation_id",
            "clawbot_client_token",
            "clawbot_websocket_url",
            "clawbot_server_url",
            "clawbot_account_id",
            "clawbot_active_account_id",
            "clawbot_app_user_id",
            sessionDefaultsKey("conversation_id", accountId: accountId),
            sessionDefaultsKey("client_token", accountId: accountId),
            sessionDefaultsKey("websocket_url", accountId: accountId),
            sessionDefaultsKey("server_url", accountId: accountId),
            sessionDefaultsKey("app_user_id", accountId: accountId)
        ].forEach { defaults.removeObject(forKey: $0) }
    }

    private func removePersistedSessionState(for accountId: String) {
        try? KeychainManager.shared.remove(forKey: pairingStateKey("active_account_id"))
        [
            "app_user_id",
            "conversation_id",
            "client_token",
            "websocket_url",
            "server_url"
        ].forEach { suffix in
            try? KeychainManager.shared.remove(forKey: sessionKeychainKey(suffix, accountId: accountId))
        }
    }

    private func pairingStateKey(_ suffix: String) -> String {
        "clawbot_\(suffix)_secure"
    }

    private func sessionDefaultsKey(_ suffix: String, accountId: String) -> String {
        "clawbot_session_\(accountId)_\(suffix)"
    }

    private func sessionKeychainKey(_ suffix: String, accountId: String) -> String {
        "clawbot_session_\(accountId)_\(suffix)_secure"
    }

    // MARK: - Heartbeat

    private func startHeartbeat() {
        stopHeartbeat()
        isConnectionActive = true

        heartbeatTimer = Timer.scheduledTimer(withTimeInterval: heartbeatInterval, repeats: true) { [weak self] _ in
            guard let self = self else { return }

            self.wsClient.ping()
        }
        if let timer = heartbeatTimer { RunLoop.main.add(timer, forMode: .common) }
    }

    private func stopHeartbeat() {
        heartbeatTimer?.invalidate()
        heartbeatTimer = nil
    }

    // MARK: - Cleanup

    deinit {
        stopHeartbeat()
        SecureLogger.shared.info("[ClawbotChannel] Service deallocated")
    }
}
