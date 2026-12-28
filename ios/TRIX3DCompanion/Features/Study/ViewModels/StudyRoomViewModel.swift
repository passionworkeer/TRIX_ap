//
//  StudyRoomViewModel.swift
//  TRIX3DCompanion
//
//  Minimal Study Room ViewModel used by the current SwiftUI study screens.
//  It stays aligned with the live StudyService / ClawbotChannelService APIs
//  and avoids depending on stale protocol shapes that no longer exist.
//

import Foundation
import Combine

@MainActor
final class StudyRoomViewModel: ObservableObject {

    @Published private(set) var roomState: StudyRoomState?
    @Published private(set) var isMemberOfRoom = false
    @Published private(set) var isConnected = false
    @Published private(set) var isLoading = false
    @Published var errorMessage: String?
    @Published var selectedDuration = 25
    @Published var maxMembers = 4
    @Published private(set) var friendCandidates: [FriendStudyCandidate] = []
    @Published private(set) var isLoadingFriends = false
    @Published var entryMode: EntryMode = .selfStudy
    @Published var roomCodeInput = ""

    enum EntryMode: String, CaseIterable, Identifiable {
        case selfStudy = "self"
        case friend = "friend"
        case code = "room"

        var id: String { rawValue }

        var label: String {
            switch self {
            case .selfStudy: return "study.room.entry.self".localized
            case .friend: return "study.room.entry.friend".localized
            case .code: return "study.room.entry.code".localized
            }
        }

        var icon: String {
            switch self {
            case .selfStudy: return "person.fill"
            case .friend: return "person.2.fill"
            case .code: return "number"
            }
        }
    }

    var isHost: Bool {
        guard isMemberOfRoom, let userId = currentUserId else { return false }
        return roomState?.hostUserId == userId
    }

    var remainingSeconds: Int? { roomState?.remainingSeconds(at: Date()) }

    var seats: [SeatItem] {
        guard let room = roomState else { return [] }
        let members = room.members.map(SeatItem.member)
        // Render actual members, but never allocate an unbounded number of
        // placeholders for a remote capacity. The creation UI offers up to 50.
        let visible = min(room.maxMembers, 50)
        guard visible > members.count else { return members }
        return members + (members.count..<visible).map(SeatItem.empty)
    }

    private let clawbotChannelService: any ClawbotChannelServiceProtocol
    private let authService: any AuthServiceProtocol
    private let studyService: StudyService
    private let friends: @MainActor () async throws -> [Friend]
    private var cancellables = Set<AnyCancellable>()
    private var reconnectTask: Task<Void, Never>?
    private var appeared = false

    private var currentUserId: String? {
        authService.isLoggedIn ? authService.currentUser?.id : nil
    }

    init(
        clawbotChannelService: (any ClawbotChannelServiceProtocol)? = nil,
        authService: (any AuthServiceProtocol)? = nil,
        studyService: StudyService? = nil,
        entryMode: EntryMode = .selfStudy,
        friends: @escaping @MainActor () async throws -> [Friend] = { try await FriendService.shared.fetchFriends() }
    ) {
        self.clawbotChannelService = clawbotChannelService ?? ClawbotChannelService.shared
        self.authService = authService ?? AuthService.shared
        self.studyService = studyService ?? StudyService.shared
        self.entryMode = entryMode
        self.friends = friends
        setupBindings()
    }

    deinit {
        reconnectTask?.cancel()
    }

    func onAppear(initialRoomState: StudyRoomState? = nil) {
        if let current = studyService.currentRoomState {
            apply(current)
        } else if !appeared, let initialRoomState {
            // A list item only carries an invitation, not confirmed membership.
            entryMode = .code
            roomCodeInput = initialRoomState.roomCode
        }
        appeared = true
        Task { [weak self] in
            guard let self else { return }
            if self.clawbotChannelService.isConnected {
                await self.refreshRoomState()
            } else {
                try? await self.clawbotChannelService.connect()
            }
        }
    }

    func onDisappear() {
        reconnectTask?.cancel()
    }

    func createRoom() async {
        guard !isLoading else { return }
        guard let userId = currentUserId else {
            errorMessage = "study.room.error.login.required".localized
            return
        }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        let result = await studyService.createStudyRoom(
            name: "study.room.default.name".localized, maxMembers: maxMembers
        )
        guard userId == currentUserId else { return }
        switch result {
        case .success:
            if let state = studyService.currentRoomState {
                apply(state)
            } else {
                errorMessage = "study.room.error.state.sync".localized
            }
        case .failure(let error):
            errorMessage = error.localizedDescription
        }
    }

    func joinRoomByCode() async {
        guard !isLoading else { return }
        guard let code = StudyRoomCode.normalized(roomCodeInput) else {
            errorMessage = "study.room.error.invalid.code".localized
            return
        }
        guard let userId = currentUserId else {
            errorMessage = "study.room.error.login.required".localized
            return
        }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        let result = await studyService.joinRoom(code)
        guard userId == currentUserId else { return }
        switch result {
        case .success:
            apply(studyService.currentRoomState)
        case .failure(let error):
            errorMessage = error.localizedDescription
        }
    }

    func joinFriendRoom(_ friend: FriendStudyCandidate) async {
        guard !isLoading else { return }
        guard friend.inRoom, let code = friend.roomCode else {
            errorMessage = "study.room.error.friend.room.unavailable".localized
            return
        }
        roomCodeInput = code
        await joinRoomByCode()
    }

    func leaveRoom() async {
        guard !isLoading, let code = roomState?.roomCode else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        if case .failure(let error) = await studyService.leaveRoom(code) {
            errorMessage = error.localizedDescription
        }
    }

    func performHostAction(_ action: StudyRoomHostAction) async {
        guard !isLoading, isHost, let code = roomState?.roomCode else { return }
        isLoading = true
        errorMessage = nil
        defer { isLoading = false }
        do {
            try await studyService.performRoomAction(action, code: code, minutes: selectedDuration)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func refreshRoomState() async {
        guard !isLoading, let code = roomState?.roomCode else { return }
        let result = await studyService.refreshRoomState()
        if case .failure(let error) = result, roomState?.roomCode == code {
            errorMessage = error.localizedDescription
        }
    }

    func loadFriendCandidates() async {
        guard !isLoadingFriends else { return }
        friendCandidates = []
        guard let userId = currentUserId else {
            errorMessage = "study.room.error.login.required".localized
            return
        }
        isLoadingFriends = true
        defer { isLoadingFriends = false }
        do {
            let contacts = try await friends()
            guard currentUserId == userId else { return }
            let rooms = try await studyService.fetchStudyRooms().get()
            guard currentUserId == userId else { return }
            friendCandidates = contacts.filter { $0.userId == userId }.map { friend in
                let room = rooms.first { room in room.members.contains { $0.userId == friend.friendId } }
                return FriendStudyCandidate(
                    id: friend.friendId, username: friend.name, avatarUrl: friend.avatarUrl,
                    isStudying: friend.isStudying, inRoom: room != nil,
                    roomCode: room?.roomCode, memberCount: room?.members.count
                )
            }
        } catch {
            if currentUserId == userId { errorMessage = error.localizedDescription }
        }
    }

    func clearError() {
        errorMessage = nil
    }

    private func setupBindings() {
        clawbotChannelService.connectionStatePublisher
            .receive(on: DispatchQueue.main)
            .sink { [weak self] state in self?.handleConnectionStateUpdate(state) }
            .store(in: &cancellables)

        // StudyService reconciles HTTP, WebSocket and logout updates before
        // publishing. Never overwrite that result with a second channel feed.
        studyService.$currentRoomState
            .sink { [weak self] state in self?.apply(state) }
            .store(in: &cancellables)

        if let auth = authService as? AuthService {
            auth.$currentUser.map { $0?.id }.removeDuplicates().dropFirst()
                .sink { [weak self] _ in
                    self?.friendCandidates = []
                    self?.roomCodeInput = ""
                    self?.errorMessage = nil
                    self?.apply(nil)
                }
                .store(in: &cancellables)
        }
    }

    private func apply(_ state: StudyRoomState?) {
        guard let state, let userId = currentUserId, state.members.contains(where: { $0.userId == userId }) else {
            if roomState != nil { roomCodeInput = "" }
            roomState = nil
            isMemberOfRoom = false
            return
        }
        roomState = state
        roomCodeInput = state.roomCode
        isMemberOfRoom = true
    }

    private func handleConnectionStateUpdate(_ state: ClawbotConnectionState) {
        let wasConnected = isConnected
        isConnected = state == .connected

        if !wasConnected && isConnected {
            reconnectTask?.cancel()
            reconnectTask = Task {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard !Task.isCancelled else { return }
                await refreshRoomState()
            }
        }
    }

}

struct FriendStudyCandidate: Identifiable {
    let id: String
    let username: String
    let avatarUrl: String?
    let isStudying: Bool
    let inRoom: Bool
    let roomCode: String?
    let memberCount: Int?
}

enum SeatItem: Identifiable {
    case member(StudyRoomMember)
    case empty(Int)

    var id: String {
        switch self {
        case .member(let member):
            return "member-\(member.userId)"
        case .empty(let index):
            return "empty-\(index)"
        }
    }
}
