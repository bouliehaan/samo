package app.samo.android.audio

import android.content.Context
import android.util.AtomicFile
import android.util.Log
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileNotFoundException

/**
 * Native's copy of the session the app is signed in with.
 *
 * Playback, downloads and the catalog sync go on with the screens closed, and
 * JS keeps its session in SecureStore, which nothing here can decrypt. So JS
 * hands it over on every sign-in and every launch, and it is kept as plain JSON
 * in the app's private files.
 *
 * It is also native's only answer to "which sessions does this device hold
 * right now?", which everything that stored a credential for later asks before
 * using it ([SamoSessionCredentials]). That makes a missing file mean something:
 * it is deleted on every sign-out, so no file is signed out, not "unknown".
 */
internal object SamoAuthMirror {
    private const val TAG = "SamoAuthMirror"
    private const val FILE_NAME = "samo-auth-mirror.v1.json"

    data class Connection(
        val type: String,
        /** The address in use, one of [addresses]. */
        val url: String,
        val credential: String,
        /** What JS files this server's rows under. It travels along because it
         *  cannot be derived from an address that changes. Null in a file
         *  written by an older build; see [key]. */
        val connectionKey: String? = null,
        /** Everywhere the server can be reached, home first. See [SamoServerAddress]. */
        val addresses: List<String> = emptyList(),
        /** What the server calls itself, to recognise it by at another address. */
        val serverId: String? = null,
    ) {
        val everyAddress: List<String> get() = addresses + url

        val key: String get() = connectionKey ?: "$type:${url.trimEnd('/')}"
    }

    /** The Samo sessions the device holds, as far as it can tell. */
    sealed interface Sessions {
        /** Every Samo session the device holds. Empty when it is signed out. */
        data class Known(val connections: List<Connection>) : Sessions

        /**
         * The file exists but cannot be read, so the device cannot say which
         * sessions it holds — the one state in which a record's own copy of
         * its credential is still worth trying.
         */
        object Unreadable : Sessions
    }

    // Read on every stream open, progress write and download attempt, from
    // the main thread as often as not, so it is served from memory. Only this
    // process writes the file, and every write ends in [adopt].
    @Volatile private var snapshot: Sessions? = null
    private val snapshotLock = Any()

    fun sessions(context: Context): Sessions {
        snapshot?.let { return it }
        return synchronized(snapshotLock) {
            snapshot ?: readSessions(context).also { snapshot = it }
        }
    }

    /** The Samo connections the device holds; empty when signed out or unreadable. */
    fun loadSamo(context: Context): List<Connection> =
        (sessions(context) as? Sessions.Known)?.connections.orEmpty()

    private fun file(context: Context) = AtomicFile(File(context.filesDir, FILE_NAME))

    private fun readSessions(context: Context): Sessions =
        try {
            parse(String(file(context).readFully()))
        } catch (_: FileNotFoundException) {
            Sessions.Known(emptyList())
        } catch (error: Exception) {
            Log.w(TAG, "auth mirror read failed", error)
            Sessions.Unreadable
        }

    /** The file's contents as sessions. Samo rows only; a row that cannot
     *  authenticate anything is not a session. */
    internal fun parse(text: String): Sessions {
        val rows = try {
            JSONArray(text)
        } catch (_: JSONException) {
            return Sessions.Unreadable
        }
        return Sessions.Known(
            rows.objects().mapNotNull { row ->
                Connection(
                    type = row.text("type")?.takeIf { it == "samo" } ?: return@mapNotNull null,
                    url = row.text("url") ?: return@mapNotNull null,
                    credential = row.text("credential") ?: return@mapNotNull null,
                    connectionKey = row.text("connectionKey"),
                    addresses = row.addresses(),
                    serverId = row.text("serverId"),
                )
            },
        )
    }

    private fun JSONArray.objects(): List<JSONObject> =
        (0 until length()).mapNotNull { optJSONObject(it) }

    private fun JSONObject.text(name: String): String? =
        if (isNull(name)) null else optString(name).takeIf { it.isNotBlank() }

    private fun JSONObject.addresses(): List<String> =
        optJSONArray("addresses")?.let { list ->
            (0 until list.length()).map { list.optString(it) }.filter { it.isNotBlank() }
        }.orEmpty()

    /** [json] is the list of sessions JS holds now. */
    internal fun save(context: Context, json: String) = synchronized(this) {
        val rows = JSONArray(json)
        // The address is native's to choose once it has looked for one on this
        // network. What JS holds can be from before the phone moved.
        if (SamoServerAddress.isCurrent) {
            val inUse = loadSamo(context).associate { it.key to it.url }
            rows.objects().forEach { row ->
                inUse[row.text("connectionKey")]?.takeIf { it in row.addresses() }?.let { row.put("url", it) }
            }
        }
        write(context, rows)
    }

    /** The server behind [connection] is reached at [url] from now on. */
    internal fun moveTo(context: Context, connection: Connection, url: String) = synchronized(this) {
        // Read again rather than remembered: the session may have been replaced,
        // or signed out of, while its addresses were being asked.
        val rows = runCatching { JSONArray(String(file(context).readFully())) }.getOrNull()
            ?: return@synchronized
        val row = rows.objects().firstOrNull {
            it.text("credential") == connection.credential && url in it.addresses()
        } ?: return@synchronized
        row.put("url", url)
        write(context, rows)
    }

    internal fun clear(context: Context) = synchronized(this) {
        file(context).delete()
        adopt(context, Sessions.Known(emptyList()))
    }

    /** The session exactly as JS saved it, for when its own copy is unreadable. */
    internal fun savedSession(context: Context): String? =
        runCatching { JSONArray(String(file(context).readFully())) }
            .getOrNull()?.objects()?.firstOrNull()?.text("session")

    private fun write(context: Context, rows: JSONArray) {
        val text = rows.toString()
        val file = file(context)
        val out = file.startWrite()
        try {
            out.write(text.toByteArray())
        } catch (error: Exception) {
            file.failWrite(out)
            throw error
        }
        file.finishWrite(out)
        adopt(context, parse(text))
    }

    /** Make [sessions] the answer from now on, and let everything holding a
     *  record for some server re-check it against the new one. */
    private fun adopt(context: Context, sessions: Sessions) {
        synchronized(snapshotLock) { snapshot = sessions }
        SamoSessionCredentials.onSessionsChanged(context.applicationContext, sessions)
    }
}

/** How JS hands its session over: every time it changes, and at every launch. */
class SamoAuthMirrorModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
    override fun getName(): String = "SamoAuthMirror"

    @ReactMethod
    fun save(sessions: String, promise: Promise) = settle(promise) {
        SamoAuthMirror.save(reactContext, sessions)
        null
    }

    @ReactMethod
    fun load(promise: Promise) = settle(promise) { SamoAuthMirror.savedSession(reactContext) }

    @ReactMethod
    fun clear(promise: Promise) = settle(promise) {
        SamoAuthMirror.clear(reactContext)
        null
    }

    private fun settle(promise: Promise, work: () -> String?) {
        try {
            promise.resolve(work())
        } catch (error: Exception) {
            promise.reject("SamoAuthMirrorError", error)
        }
    }
}
