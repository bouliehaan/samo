package app.samo.android.audio

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.system.Os
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

/**
 * The folder on the SD card the user keeps downloads in, reached through the
 * system's document provider.
 *
 * One song is one file there, under one name. The provider never replaces a
 * file: asked to create a name that is taken it makes "x.audio (1)", and that is
 * how a card once filled up with nine copies of the same songs.
 */
internal class SamoDownloadFolder(private val resolver: ContentResolver, private val tree: Uri) {
    class Item(val name: String, val uri: Uri, val size: Long)

    private val rootId: String = DocumentsContract.getTreeDocumentId(tree)

    /**
     * Puts [source] in the folder as [name] and returns its address there. A
     * whole file of that name and size is the same song, and is used as it is.
     * Throws, leaving nothing behind, unless every byte has reached the card.
     */
    fun put(source: File, name: String, mimeType: String): Uri {
        val size = source.length()
        if (size == 0L) throw IOException("Nothing in ${source.name}")
        val existing = find(name)
        if (existing?.size == size) return existing.uri
        // What is there under that name is cut short or out of date.
        val target = existing?.uri
            ?: DocumentsContract.createDocument(
                resolver,
                DocumentsContract.buildDocumentUriUsingTree(tree, rootId),
                mimeType,
                name,
            )
            ?: throw IOException("The folder takes no new files. Pick it again to renew access.")
        try {
            write(source, size, target)
            return target
        } catch (error: Exception) {
            runCatching { DocumentsContract.deleteDocument(resolver, target) }
            throw error
        }
    }

    private fun write(source: File, size: Long, target: Uri) {
        val descriptor = resolver.openFileDescriptor(target, "wt")
            ?: throw IOException("Could not open the file on the card")
        descriptor.use {
            val card = Os.fstatvfs(it.fileDescriptor)
            if (card.f_bavail * card.f_frsize < size) throw IOException("The card is full")
            val output = FileOutputStream(it.fileDescriptor)
            source.inputStream().use { input -> input.copyTo(output, 64 * 1024) }
            // A card that runs out of room may say so only now, or never.
            it.fileDescriptor.sync()
            val written = Os.fstat(it.fileDescriptor).st_size
            if (written != size) throw IOException("Only $written of $size bytes reached the card")
        }
    }

    /** Null when there is none, or when this provider does not address its
     *  documents by path, as the one for SD cards does. */
    private fun find(name: String): Item? {
        val id = if (rootId.endsWith(":")) rootId + name else "$rootId/$name"
        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
        return runCatching {
            resolver.query(uri, COLUMNS, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst() || cursor.getString(1) != name) return@use null
                Item(name, uri, if (cursor.isNull(3)) -1 else cursor.getLong(3))
            }
        }.getOrNull()
    }

    /** Every file in the folder and the folders in it that [wanted] names.
     *  Throws when the card cannot be read, which is not the same as empty. */
    fun list(wanted: (String) -> Boolean): List<Item> {
        val found = ArrayList<Item>()
        val folders = ArrayDeque(listOf(rootId))
        while (folders.isNotEmpty()) {
            val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, folders.removeFirst())
            val cursor = resolver.query(children, COLUMNS, null, null, null)
                ?: throw IOException("The folder cannot be read")
            cursor.use {
                while (it.moveToNext()) {
                    val id = it.getString(0) ?: continue
                    val name = it.getString(1) ?: continue
                    if (it.getString(2) == Document.MIME_TYPE_DIR) {
                        folders.add(id)
                    } else if (wanted(name)) {
                        val uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)
                        found.add(Item(name, uri, if (it.isNull(3)) -1 else it.getLong(3)))
                    }
                }
            }
        }
        return found
    }

    companion object {
        private val COLUMNS = arrayOf(
            Document.COLUMN_DOCUMENT_ID,
            Document.COLUMN_DISPLAY_NAME,
            Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE,
        )

        private val SONG = Regex("""\.audio( \(\d+\))?$""", RegexOption.IGNORE_CASE)

        /** Also the "x.audio (1)" the provider made of a name that was taken. */
        fun isSong(name: String): Boolean = SONG.containsMatchIn(name)
    }
}
