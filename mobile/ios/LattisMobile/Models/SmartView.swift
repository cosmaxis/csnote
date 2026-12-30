import Foundation

/// Lightweight Smart View: detects Markdown structure in a note and renders a
/// small block model the SwiftUI view turns into headings, bullets, task
/// rows and paragraphs.
struct SmartViewDocument: Equatable {
    enum Block: Equatable {
        case heading(String, level: Int)
        case bullet(String)
        case task(String, done: Bool)
        case paragraph(String)
        case checklistDone(Int, Int)
    }

    let blocks: [Block]

    var isStructured: Bool {
        blocks.contains { block in
            switch block {
            case .heading, .bullet, .task: return true
            case .paragraph, .checklistDone: return false
            }
        }
    }

    var openTaskCount: Int {
        blocks.reduce(0) { count, block in
            if case .task(_, let done) = block, !done { return count + 1 }
            return count
        }
    }

    static func parse(_ markdown: String) -> SmartViewDocument {
        var blocks: [Block] = []
        for rawLine in markdown.components(separatedBy: "\n") {
            let line = rawLine.trimmingCharacters(in: .whitespaces)
            if line.isEmpty { continue }
            if line.hasPrefix("### ") {
                blocks.append(.heading(String(line.dropFirst(4)), level: 3))
            } else if line.hasPrefix("## ") {
                blocks.append(.heading(String(line.dropFirst(3)), level: 2))
            } else if line.hasPrefix("# ") {
                blocks.append(.heading(String(line.dropFirst(2)), level: 1))
            } else if line.hasPrefix("- [ ] ") {
                blocks.append(.task(String(line.dropFirst(6)), done: false))
            } else if line.hasPrefix("- [x] ") || line.hasPrefix("- [X] ") {
                blocks.append(.task(String(line.dropFirst(6)), done: true))
            } else if line.hasPrefix("- ") || line.hasPrefix("* ") {
                blocks.append(.bullet(String(line.dropFirst(2))))
            } else {
                blocks.append(.paragraph(line))
            }
        }
        return SmartViewDocument(blocks: blocks)
    }
}
