package app.samo.android.audio

import android.content.ContentResolver
import android.net.Uri
import android.provider.DocumentsContract
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import java.io.File
import java.util.concurrent.Executors

/**
 * The SD card folder the user picked (a SAF tree): copies a download into it
 * chunk by chunk, lists, deletes, and reads and writes the small text files
 * kept there. Downloading itself is [SamoDownloads]' work.
 */
class SamoFileSystemModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
    // Run copies on a dedicated single-thread pool so concurrent SAF copies
    // don't fight for the same buffer, and so the JS thread is never blocked
    // waiting on disk I/O.
    private val ioExecutor = Executors.newSingleThreadExecutor()

    override fun getName(): String = "SamoFileSystem"

    @ReactMethod
    fun streamCopyToSaf(
        sourceFileUri: String,
        parentTreeUri: String,
        fileName: String,
        mimeType: String,
        promise: Promise,
    ) {
        ioExecutor.execute {
            try {
                val source = File(Uri.parse(sourceFileUri).path ?: sourceFileUri)
                val uri = SamoDownloadFolder(reactContext.contentResolver, Uri.parse(parentTreeUri))
                    .put(source, fileName, mimeType)
                promise.resolve(uri.toString())
            } catch (error: Exception) {
                promise.reject("SAMO_FS_ERROR", error.message ?: "Copy failed", error)
            }
        }
    }

    @ReactMethod
    fun listDownloadAudioFiles(treeUriString: String, promise: Promise) {
        ioExecutor.execute {
            try {
                val files = SamoDownloadFolder(reactContext.contentResolver, Uri.parse(treeUriString))
                    .list { SamoDownloadFolder.isSong(it) || it == REGISTRY_SIDECAR_FILE_NAME }
                val results = Arguments.createArray()
                for (file in files) {
                    val map = Arguments.createMap()
                    map.putString("uri", file.uri.toString())
                    map.putString("name", file.name)
                    map.putDouble("size", file.size.toDouble())
                    results.pushMap(map)
                }
                promise.resolve(results)
            } catch (error: Exception) {
                promise.reject("SAMO_FS_ERROR", error.message ?: "Could not list folder", error)
            }
        }
    }

    /** Says how many of [documentUris] it deleted. */
    @ReactMethod
    fun deleteDocuments(documentUris: ReadableArray, promise: Promise) {
        ioExecutor.execute {
            promise.resolve(
                (0 until documentUris.size()).count { index ->
                    runCatching {
                        DocumentsContract.deleteDocument(
                            reactContext.contentResolver,
                            Uri.parse(documentUris.getString(index)),
                        )
                    }.getOrDefault(false)
                },
            )
        }
    }

    @ReactMethod
    fun readTextDocument(documentUriString: String, promise: Promise) {
        ioExecutor.execute {
            try {
                val documentUri = Uri.parse(documentUriString)
                val text =
                    reactContext.contentResolver.openInputStream(documentUri)?.use { input ->
                        input.bufferedReader().readText()
                    } ?: ""
                promise.resolve(text)
            } catch (error: Exception) {
                promise.reject("SAMO_FS_ERROR", error.message ?: "Could not read document", error)
            }
        }
    }

    @ReactMethod
    fun writeTextDocument(
        treeUriString: String,
        fileName: String,
        text: String,
        promise: Promise,
    ) {
        ioExecutor.execute {
            try {
                val resolver: ContentResolver = reactContext.contentResolver
                val treeUri = Uri.parse(treeUriString)
                val treeDocId = DocumentsContract.getTreeDocumentId(treeUri)
                val parentDocUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, treeDocId)
                val safeFileName = fileName.ifBlank { REGISTRY_SIDECAR_FILE_NAME }
                val documentUri =
                    findDirectChildDocumentUri(resolver, treeUri, treeDocId, safeFileName)
                        ?: DocumentsContract.createDocument(
                            resolver,
                            parentDocUri,
                            "application/json",
                            safeFileName,
                        )
                        ?: throw IllegalStateException(
                            "Could not create metadata file in the chosen folder.",
                        )
                val output =
                    resolver.openOutputStream(documentUri, "wt")
                        ?: throw IllegalStateException("Could not open metadata file for writing.")
                output.bufferedWriter(Charsets.UTF_8).use { writer ->
                    writer.write(text)
                    writer.flush()
                }
                promise.resolve(documentUri.toString())
            } catch (error: Exception) {
                promise.reject("SAMO_FS_ERROR", error.message ?: "Could not write document", error)
            }
        }
    }

    private fun findDirectChildDocumentUri(
        resolver: ContentResolver,
        treeUri: Uri,
        documentId: String,
        displayName: String,
    ): Uri? {
        val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, documentId)
        val projection =
            arrayOf(
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
            )
        val cursor = resolver.query(childrenUri, projection, null, null, null) ?: return null
        cursor.use {
            val idIndex =
                it.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
            val nameIndex =
                it.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
            while (it.moveToNext()) {
                val childId = it.getString(idIndex) ?: continue
                val name = it.getString(nameIndex) ?: continue
                if (name == displayName) {
                    return DocumentsContract.buildDocumentUriUsingTree(treeUri, childId)
                }
            }
        }
        return null
    }

    companion object {
        private const val REGISTRY_SIDECAR_FILE_NAME = "samo-download-registry.json"
    }
}
