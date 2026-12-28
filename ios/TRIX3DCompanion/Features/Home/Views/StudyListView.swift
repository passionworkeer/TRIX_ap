//
//  StudyListView.swift
//  TRIX3DCompanion
//
//  Study tab placeholder view showing study rooms and sessions
//

import SwiftUI
import ActivityIndicatorView

// MARK: - Localization Helper
private func L(_ key: String) -> String {
    NSLocalizedString(key, comment: "")
}

// MARK: - Study List View

/// Main study screen showing available study rooms and active sessions
struct StudyListView: View {

    // MARK: - Environment Objects

    @EnvironmentObject private var appState: AppState

    // MARK: - State

    @State private var selectedSegment = 0
    @State private var isCreatingRoom = false
    @ObservedObject private var studyService = StudyService.shared
    @ObservedObject private var auth = AuthService.shared
    @State private var joiningRoom = false
    @State private var joinError: String?
    @State private var roomListError: String?
    @State private var selectedRoomState: StudyRoomState?

    // Backend data (loaded from API)
    @State private var activeRooms: [StudyRoom] = []
    @State private var upcomingSessions: [DemoStudySession] = []
    @State private var isLoading = false

    private let sampleSessions = [
        DemoStudySession(
            id: "1",
            title: "Linear Algebra",
            date: "Today, 3:00 PM",
            duration: "1h",
            participants: ["Alex", "Jordan", "Taylor"]
        ),
        DemoStudySession(
            id: "2",
            title: "Organic Chemistry",
            date: "Tomorrow, 10:00 AM",
            duration: "2h",
            participants: ["Sam", "Casey"]
        )
    ]

    // MARK: - Body

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                // Segmented control
                segmentControl
                    .padding()

                // Content based on selection
                ScrollView {
                    VStack(spacing: 20) {
                        if selectedSegment == 0 {
                            activeRoomsSection
                        } else {
                            upcomingSessionsSection
                        }
                    }
                    .padding()
                }
                .refreshable {
                    await loadData()
                }
            }
            .background(backgroundGradient)
            .uiTestMarker(StudyAccessibilityIdentifiers.screen)
            .safeAreaInset(edge: .bottom) {
                Color.clear
                    .frame(height: 100)
            }
            .navigationTitle("Study")
            .navigationBarTitleDisplayMode(.large)
            .toolbar {
                ToolbarItem(placement: .navigationBarTrailing) {
                    Button(action: { isCreatingRoom = true }) {
                        Image(systemName: studyService.currentRoomState == nil ? "plus.circle.fill" : "door.left.hand.open")
                            .foregroundColor(.brandPurple)
                            .font(.title2)
                    }
                    .accessibilityLabel("study.room.title".localized)
                    .accessibilityIdentifier("study.room.open")
                    .disabled(joiningRoom)
                }
            }
            .sheet(isPresented: $isCreatingRoom, onDismiss: reloadRooms) {
                CreateStudyRoomView()
            }
            .sheet(item: $selectedRoomState, onDismiss: reloadRooms) { roomState in
                StudyRoomView(roomState: roomState)
            }
            .alert("study.room.error.title".localized, isPresented: Binding(
                get: { joinError != nil }, set: { if !$0 { joinError = nil } }
            )) {
                Button("action.confirm".localized) { joinError = nil }
            } message: {
                Text(joinError ?? "")
            }
            .task(id: auth.currentUser?.id) {
                activeRooms = []
                upcomingSessions = []
                roomListError = nil
                selectedRoomState = nil
                joinError = nil
                await loadData()
            }
        }
    }

    // MARK: - Data Loading

    private func reloadRooms() {
        Task { await loadRooms() }
    }

    private func loadRooms() async {
        let owner = auth.currentUser?.id
        let result = await studyService.fetchStudyRooms()
        guard !Task.isCancelled, owner == auth.currentUser?.id else { return }
        switch result {
        case .success(let rooms):
            activeRooms = rooms
            roomListError = nil
        case .failure(let failure):
            activeRooms = []
            roomListError = failure.localizedDescription
        }
    }

    private func loadData() async {
        isLoading = true
        defer { isLoading = false }
        let owner = auth.currentUser?.id
        await loadRooms()
        guard !Task.isCancelled, owner == auth.currentUser?.id else { return }

        // Fetch study sessions from backend
        do {
            let sessions: [StudySession] = try await APIClient.shared.get(.studySessions)
            guard !Task.isCancelled, owner == auth.currentUser?.id else { return }
            upcomingSessions = sessions.map { session in
                DemoStudySession(
                    id: session.id,
                    title: session.subject ?? "Study Session",
                    date: formatDate(session.startedAt),
                    duration: formatDuration(session.duration),
                    participants: []
                )
            }
        } catch {
            guard !Task.isCancelled, owner == auth.currentUser?.id else { return }
            upcomingSessions = sampleSessions
        }
    }

    private func formatDate(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.dateFormat = "MMM d, h:mm a"
        return formatter.string(from: date)
    }

    private func formatDuration(_ duration: Int) -> String {
        let hours = duration / 3600
        let minutes = (duration % 3600) / 60
        if hours > 0 {
            return "\(hours)h"
        } else {
            return "\(minutes)m"
        }
    }

    // MARK: - View Components

    /// Segmented control for filtering
    private var segmentControl: some View {
        Picker("", selection: $selectedSegment) {
            Text("study.active.rooms".localized).tag(0)
            Text("study.my.sessions".localized).tag(1)
        }
        .pickerStyle(.segmented)
        .padding(4)
        .trixSurfaceCard(cornerRadius: 12, borderOpacity: 0.2, shadowOpacity: 0.05, shadowRadius: 6)
    }

    /// Active study rooms section
    private var activeRoomsSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            // Stats header
            statsHeader

            Text(L("study.active.rooms.title"))
                .font(.headline)
                .fontWeight(.semibold)
                .foregroundColor(.primary)

            if let current = studyService.currentRoomState {
                Button(current.roomCode) { selectedRoomState = current }
                    .buttonStyle(.bordered)
            }
            if let roomListError {
                Text(roomListError).foregroundStyle(.secondary)
                Button("study.room.reload".localized, action: reloadRooms)
            }
            if activeRooms.isEmpty, !isLoading {
                Button("study.room.entry.code".localized) { isCreatingRoom = true }
                    .buttonStyle(.borderedProminent)
            }
            VStack(spacing: 12) {
                ForEach(activeRooms) { room in
                    StudyRoomCard(room: room, onJoin: { joinRoom(room) })
                        .buttonStyle(.plain)
                        .disabled(joiningRoom)
                }
            }
        }
    }

    /// Upcoming sessions section
    private var upcomingSessionsSection: some View {
        VStack(alignment: .leading, spacing: 16) {
            Text("study.scheduled.sessions".localized)
                .font(.headline)
                .fontWeight(.semibold)

            if upcomingSessions.isEmpty {
                emptySessionsState
            } else {
                VStack(spacing: 12) {
                    ForEach(upcomingSessions) { session in
                        StudySessionCard(session: session)
                    }
                }
            }
        }
    }

    /// Statistics header
    private var statsHeader: some View {
        HStack(spacing: 12) {
            StatBox(
                title: "study.active.rooms".localized,
                value: "\(activeRooms.count)",
                icon: "door.left.hand.open",
                color: .brandPurple
            )

            StatBox(
                title: "study.total.studying".localized,
                value: "\(activeRooms.reduce(0) { $0 + $1.members.count })",
                icon: "person.2.fill",
                color: .info
            )

            StatBox(
                title: "study.your.time".localized,
                value: appState.formattedStudyTime,
                icon: "clock.fill",
                color: .success
            )
        }
    }

    /// Empty state for sessions
    private var emptySessionsState: some View {
        VStack(spacing: 16) {
            Image(systemName: "calendar.badge.plus")
                .font(.system(size: 50))
                .foregroundColor(.brandPurple.opacity(0.3))

            Text("study.no.upcoming".localized)
                .font(.headline)
                .foregroundColor(.secondary)

            Text("Join a study room or create your own session")
                .font(.subheadline)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)

            Button(action: { isCreatingRoom = true }) {
                Text("study.create.session".localized)
                    .font(.subheadline)
                    .fontWeight(.semibold)
                    .foregroundColor(.white)
                    .padding(.horizontal, 20)
                    .padding(.vertical, 10)
                    .background(.brandPurple)
                    .clipShape(Capsule())
            }
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }

    /// Background gradient
    private var backgroundGradient: some View {
        Color.clear.trixPageBackground(
            colors: [
                Color.brandPurple.opacity(0.16),
                Color.brandPink.opacity(0.1),
                Color.cyan.opacity(0.08),
                Color.clear
            ]
        )
    }

    // MARK: - Actions

    private func joinRoom(_ room: StudyRoom) {
        guard !joiningRoom else { return }
        joiningRoom = true
        let owner = auth.currentUser?.id
        Task {
            defer { joiningRoom = false }
            let result = await studyService.joinRoom(room.roomCode)
            guard owner == auth.currentUser?.id else { return }
            switch result {
            case .success:
                selectedRoomState = studyService.currentRoomState
            case .failure(let error):
                joinError = error.localizedDescription
            }
        }
    }
}

// MARK: - Study Room Card

/// Card displaying study room information
struct StudyRoomCard: View {
    let room: StudyRoom
    let onJoin: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // Header
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(room.name)
                        .font(.headline)
                        .fontWeight(.semibold)

                    Text("Study Room")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }

                Spacer()

                // Status badge
                HStack(spacing: 4) {
                    Circle()
                        .fill(.success)
                        .frame(width: 8, height: 8)

                    Text("study.room.state.\(room.sessionState.rawValue)".localized)
                        .font(.caption2)
                        .fontWeight(.semibold)
                }
                .foregroundColor(.success)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(.success.opacity(0.1))
                .clipShape(Capsule())
            }

            // Info row
            HStack(spacing: 16) {
                Label("\(room.members.count)/\(room.maxMembers)", systemImage: "person.2")
                    .font(.caption)

                Spacer()

                Label("by \(room.hostUserId)", systemImage: "person.circle")
                    .font(.caption)
            }
            .foregroundColor(.secondary)

            // Progress bar
            ProgressView(value: Double(room.members.count), total: Double(room.maxMembers))
                .tint(.brandPurple)

            // Join button
            Button(action: onJoin) {
                HStack {
                    Image(systemName: "arrow.right.circle.fill")
                    Text("study.join.room".localized)
                }
                .font(.subheadline)
                .fontWeight(.semibold)
                .foregroundColor(.white)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 10)
                .background(
                    LinearGradient(
                        colors: [.brandPurple, .brandPink],
                        startPoint: .leading,
                        endPoint: .trailing
                    )
                )
                .clipShape(RoundedRectangle(cornerRadius: 10))
            }
            .buttonStyle(.plain)
        }
        .padding()
        .background(
            LinearGradient(
                colors: [
                    Color.brandPurple.opacity(0.12),
                    Color.brandPink.opacity(0.08),
                    Color.textPrimary.opacity(0.08)
                ],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        )
        .trixSurfaceCard(cornerRadius: 16, borderOpacity: 0.22, shadowOpacity: 0.06, shadowRadius: 10)
    }
}

// MARK: - Study Session Card

/// Card displaying scheduled study session
struct StudySessionCard: View {
    let session: DemoStudySession

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(session.title)
                        .font(.headline)
                        .fontWeight(.semibold)

                    Text(session.date)
                        .font(.caption)
                        .foregroundColor(.secondary)
                }

                Spacer()

                Label(session.duration, systemImage: "clock")
                    .font(.caption)
                    .foregroundColor(.secondary)
            }

            Divider()

            HStack(spacing: 8) {
                ForEach(session.participants.prefix(3), id: \.self) { participant in
                    Text(participant)
                        .font(.caption2)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(.brandPurple.opacity(0.1))
                        .clipShape(Capsule())
                }

                if session.participants.count > 3 {
                    Text("+\(session.participants.count - 3)")
                        .font(.caption2)
                        .foregroundColor(.secondary)
                }

                Spacer()
            }
        }
        .padding()
        .trixSurfaceCard(cornerRadius: 12, borderOpacity: 0.18, shadowOpacity: 0.04, shadowRadius: 6)
    }
}

// MARK: - Stat Box

/// Small stat box
struct StatBox: View {
    let title: String
    let value: String
    let icon: String
    let color: Color

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Image(systemName: icon)
                .foregroundColor(color)
                .font(.title3)

            Text(value)
                .font(.headline)
                .fontWeight(.bold)

            Text(title)
                .font(.caption2)
                .foregroundColor(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding()
        .background(
            LinearGradient(
                colors: [color.opacity(0.18), Color.textPrimary.opacity(0.12)],
                startPoint: .topLeading,
                endPoint: .bottomTrailing
            )
        )
        .trixSurfaceCard(cornerRadius: 12, borderOpacity: 0.18, shadowOpacity: 0.04, shadowRadius: 6)
    }
}

// MARK: - Create Study Room View

/// The native channel supports a capacity and an invitation code. Use the
/// same room screen for creation and joining so the returned code stays visible.
struct CreateStudyRoomView: View {
    var body: some View {
        StudyRoomView(entryMode: .code)
    }
}

// MARK: - Models

/// Demo version of StudySession for UI preview purposes
/// Uses simplified structure different from APIEndpoints.StudySession
struct DemoStudySession: Identifiable {
    let id: String
    let title: String
    let date: String
    let duration: String
    let participants: [String]
}

// MARK: - Preview

#Preview("Study List - Rooms") {
    StudyListView()
        .environmentObject(AppState.shared)
}

#Preview("Study Room Card") {
    VStack(spacing: 12) {
        StudyRoomCard(room: StudyRoom(
            id: "1",
            roomCode: "ABC123",
            name: "Calculus Study",
            hostUserId: "user1",
            maxMembers: 20,
            members: [],
            sessionState: .focusing,
            createdAt: Date(),
            updatedAt: Date()
        ), onJoin: {})

        StudySessionCard(session: DemoStudySession(
            id: "1",
            title: "Linear Algebra",
            date: "Today, 3:00 PM",
            duration: "1h",
            participants: ["Alex", "Jordan", "Taylor"]
        ))
    }
    .padding()
    .background(Color.tertiaryBackground.opacity(0.1))
}
