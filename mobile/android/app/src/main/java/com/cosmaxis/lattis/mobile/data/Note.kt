package com.cosmaxis.lattis.mobile.data

import org.json.JSONArray
import org.json.JSONObject

/**
 * Decoded `Note` JSON shared with the Rust core (`lattis_core::types::Note`)
 * and the desktop client (`types.ts`).
 */
data class Note(
    val id: String,
    val title: String,
    val content: String,
    val summary: String,
    val category: String,
    val tags: List<String>,
    val pinned: Boolean,
    val createdAt: Long,
    val updatedAt: Long,
    val deletedAt: Long? = null,
    val sortRank: Double? = null,
    val syncVersion: Long? = null,
    val syncAccountUid: String? = null,
    val syncContentIncomplete: Boolean? = null,
    val aiStatus: String = "raw",
    val security: NoteSecurity = NoteSecurity(),
) {
    val displayTitle: String
        get() = when {
            security.sealed && title.isEmpty() -> "Sealed note"
            title.isEmpty() -> "Untitled"
            else -> title
        }

    fun toJson(): JSONObject = JSONObject().apply {
        put("id", id)
        put("title", title)
        put("content", content)
        put("summary", summary)
        put("category", category)
        put("tags", JSONArray(tags))
        put("pinned", pinned)
        put("createdAt", createdAt)
        put("updatedAt", updatedAt)
        deletedAt?.let { put("deletedAt", it) }
        sortRank?.let { put("sortRank", it) }
        syncVersion?.let { put("syncVersion", it) }
        syncAccountUid?.let { put("syncAccountUid", it) }
        syncContentIncomplete?.let { put("syncContentIncomplete", it) }
        put("aiStatus", aiStatus)
        put("security", security.toJson())
    }

    companion object {
        fun fromJson(json: JSONObject): Note {
            val tags = json.optJSONArray("tags")?.let { array ->
                List(array.length()) { index -> array.getString(index) }
            } ?: emptyList()
            return Note(
                id = json.getString("id"),
                title = json.optString("title"),
                content = json.optString("content"),
                summary = json.optString("summary"),
                category = json.optString("category", "Uncategorized"),
                tags = tags,
                pinned = json.optBoolean("pinned", false),
                createdAt = json.optLong("createdAt"),
                updatedAt = json.optLong("updatedAt"),
                deletedAt = if (json.has("deletedAt") && !json.isNull("deletedAt")) json.getLong("deletedAt") else null,
                sortRank = if (json.has("sortRank") && !json.isNull("sortRank")) json.getDouble("sortRank") else null,
                syncVersion = if (json.has("syncVersion") && !json.isNull("syncVersion")) json.getLong("syncVersion") else null,
                syncAccountUid = if (json.has("syncAccountUid") && !json.isNull("syncAccountUid")) json.getString("syncAccountUid") else null,
                syncContentIncomplete = if (json.has("syncContentIncomplete") && !json.isNull("syncContentIncomplete")) json.getBoolean("syncContentIncomplete") else null,
                aiStatus = json.optString("aiStatus", "raw"),
                security = json.optJSONObject("security")?.let { NoteSecurity.fromJson(it) } ?: NoteSecurity(),
            )
        }

        fun listFromJson(json: String): List<Note> {
            val array = JSONArray(json)
            return List(array.length()) { index -> fromJson(array.getJSONObject(index)) }
        }

        fun listToJson(notes: List<Note>): String {
            val array = JSONArray()
            notes.forEach { array.put(it.toJson()) }
            return array.toString()
        }

        fun sample(): List<Note> = listOf(
            Note(
                id = "welcome",
                title = "Welcome to Lattis",
                content = "This note lives in your encrypted local vault.\n\nUse Quick Capture to add a thought, Smart View to read structure, and seal it with the post-quantum vault.",
                summary = "Local-first notes with a post-quantum vault",
                category = "Ideas",
                tags = listOf("intro"),
                pinned = true,
                createdAt = 1_735_689_600_000,
                updatedAt = 1_735_689_600_000,
            )
        )
    }
}

/** Mirrors `NoteSecurityMeta`. */
data class NoteSecurity(
    val sealed: Boolean = false,
    val locked: Boolean? = null,
    val cipherPayload: String? = null,
    val ivBase64: String? = null,
    val kemCiphertext: String? = null,
    val kemKeyId: String? = null,
    val contentDigest: String? = null,
    val merkleBatchId: String? = null,
    val sealedAt: Long? = null,
) {
    fun toJson(): JSONObject = JSONObject().apply {
        put("sealed", sealed)
        locked?.let { put("locked", it) }
        cipherPayload?.let { put("cipherPayload", it) }
        ivBase64?.let { put("ivBase64", it) }
        kemCiphertext?.let { put("kemCiphertext", it) }
        kemKeyId?.let { put("kemKeyId", it) }
        contentDigest?.let { put("contentDigest", it) }
        merkleBatchId?.let { put("merkleBatchId", it) }
        sealedAt?.let { put("sealedAt", it) }
    }

    companion object {
        fun fromJson(json: JSONObject): NoteSecurity = NoteSecurity(
            sealed = json.optBoolean("sealed", false),
            locked = if (json.has("locked") && !json.isNull("locked")) json.getBoolean("locked") else null,
            cipherPayload = json.optStringOrNull("cipherPayload"),
            ivBase64 = json.optStringOrNull("ivBase64"),
            kemCiphertext = json.optStringOrNull("kemCiphertext"),
            kemKeyId = json.optStringOrNull("kemKeyId"),
            contentDigest = json.optStringOrNull("contentDigest"),
            merkleBatchId = json.optStringOrNull("merkleBatchId"),
            sealedAt = if (json.has("sealedAt") && !json.isNull("sealedAt")) json.getLong("sealedAt") else null,
        )
    }
}

internal fun JSONObject.optStringOrNull(key: String): String? =
    if (has(key) && !isNull(key)) getString(key) else null
