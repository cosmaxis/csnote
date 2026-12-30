import SwiftUI

/// Smart View tab: reads the note set through a structure-aware renderer
/// (headings, bullets, open tasks) with a per-note Smart View document.
struct SmartViewScreen: View {
    @ObservedObject var store: NotesStore
    @State private var selectedNote: Note?

    var body: some View {
        NavigationStack {
            List {
                Section("Open tasks") {
                    if openTasks.isEmpty {
                        Text("Nothing open. Capture a task with - [ ] in Quick Capture.").foregroundStyle(.secondary)
                    }
                    ForEach(openTasks, id: \.id) { task in
                        HStack {
                            Image(systemName: "circle")
                            Text(task.text)
                        }
                    }
                }
                Section("Notes") {
                    ForEach(store.notes.sorted { $0.updatedAt > $1.updatedAt }) { note in
                        Button {
                            selectedNote = note
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(note.displayTitle).font(.headline)
                                let document = SmartViewDocument.parse(note.content)
                                if document.isStructured {
                                    Text("Structured · \(document.openTaskCount) open tasks")
                                        .font(.caption).foregroundStyle(.secondary)
                                } else {
                                    Text(note.content).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Smart View")
            .sheet(item: $selectedNote) { note in
                NavigationStack {
                    SmartViewDocumentView(document: SmartViewDocument.parse(note.content))
                        .navigationTitle(note.displayTitle)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) {
                                Button("Done") { selectedNote = nil }
                            }
                        }
                }
            }
        }
    }

    /// Open tasks with a per-task identity (note id + block index) so
    /// multiple tasks in one note stay distinct in the ForEach.
    private struct OpenTask: Identifiable {
        let id: String
        let noteId: String
        let text: String
    }

    private var openTasks: [OpenTask] {
        store.notes.flatMap { note -> [OpenTask] in
            SmartViewDocument.parse(note.content).blocks.enumerated().compactMap { index, block in
                if case .task(let text, let done) = block, !done {
                    return OpenTask(id: "\(note.id)#\(index)", noteId: note.id, text: text)
                }
                return nil
            }
        }
    }
}

/// Renders one note's Smart View blocks.
struct SmartViewDocumentView: View {
    let document: SmartViewDocument

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(document.blocks.enumerated()), id: \.offset) { _, block in
                    switch block {
                    case .heading(let text, let level):
                        Text(text)
                            .font(level == 1 ? .title : level == 2 ? .title2 : .title3)
                            .bold()
                    case .bullet(let text):
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("•")
                            Text(text)
                        }
                    case .task(let text, let done):
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Image(systemName: done ? "checkmark.circle.fill" : "circle")
                                .foregroundStyle(done ? .green : .secondary)
                            Text(text).strikethrough(done)
                        }
                    case .paragraph(let text):
                        Text(text)
                    case .checklistDone(let done, let total):
                        Text("\(done) of \(total) done").font(.caption).foregroundStyle(.secondary)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding()
        }
    }
}
