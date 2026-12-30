package com.cosmaxis.lattis.mobile.ui

/** Lightweight Smart View: detects Markdown structure in a note body. */
sealed class SmartBlock {
    data class Heading(val text: String, val level: Int) : SmartBlock()
    data class Bullet(val text: String) : SmartBlock()
    data class Task(val text: String, val done: Boolean) : SmartBlock()
    data class Paragraph(val text: String) : SmartBlock()

    companion object {
        fun parse(markdown: String): List<SmartBlock> = markdown.lineSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .map { line ->
                when {
                    line.startsWith("### ") -> Heading(line.removePrefix("### "), 3)
                    line.startsWith("## ") -> Heading(line.removePrefix("## "), 2)
                    line.startsWith("# ") -> Heading(line.removePrefix("# "), 1)
                    line.startsWith("- [ ] ") -> Task(line.removePrefix("- [ ] "), false)
                    line.startsWith("- [x] ") || line.startsWith("- [X] ") -> Task(line.drop(6), true)
                    line.startsWith("- ") || line.startsWith("* ") -> Bullet(line.drop(2))
                    else -> Paragraph(line)
                }
            }
            .toList()
    }
}

fun openTaskCount(content: String): Int =
    SmartBlock.parse(content).count { it is SmartBlock.Task && !it.done }
