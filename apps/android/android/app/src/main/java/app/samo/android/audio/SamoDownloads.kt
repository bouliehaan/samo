package app.samo.android.audio

import android.content.Context
import android.os.SystemClock
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.WritableArray
import com.facebook.react.bridge.WritableMap
import kotlinx.coroutines.channels.Channel
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * What is downloaded, and what still has to be.
 *
 * The registry is one JSON file in filesDir. One thread owns it: every change
 * runs there, and each publishes an immutable copy that any thread may read.
 * [SamoDownloadWorker] works through the queued rows, a few at a time, in a
 * single WorkManager job, so a thousand-song playlist is a thousand rows here
 * and not a thousand jobs for the system to juggle.
 *
 * Two promises are kept without anybody asking:
 *  - a downloaded playlist holds every song the playlist has ([topUpPlaylists]);
 *  - a row that says "downloaded" has its file. One whose file is gone is
 *    fetched again.
 *
 * JS hears about changes as a `SamoDownloadsChanged` event carrying only the
 * rows that changed. Not the whole registry: that re-serialized every finished
 * download for each progress tick, and the JS thread fell behind.
 */
internal object SamoDownloads {
    private const val TAG = "SamoDownloads"

    // Internal storage, never the SD card: this is the source of truth for what
    // is downloaded, and SAF permissions can be gone when it has to be read.
    private const val REGISTRY_FILE = "samo-downloads-registry.json"
    private const val REGISTRY_PERSIST_DEBOUNCE_MS = 750L
    /** A change is heard at once, and those on its heels together. Each one has
     *  the screens work out again what is downloaded and how far along. */
    private const val LISTENER_NOTIFY_DELAY_MS = 50L
    private const val LISTENER_NOTIFY_INTERVAL_MS = 500L

    private const val QUEUE_WORK = "samo-downloads"
    private const val QUEUE_WORK_WIFI = "samo-downloads-wifi"

    /** How often one song may fail before it waits for the recovery sweep. */
    private const val MAX_STRIKES = 3
    private const val STRIKE_DELAY_MS = 10_000L

    // True while the player wants to play and has no audio. See [linkIsNeeded].
    @Volatile var playerStarved = false

    /** Transfers stop for as long as this is true: what is playing comes first. */
    fun linkIsNeeded(context: Context): Boolean =
        playerStarved || SamoTracks.store(context).needsLink()

    private val ioExecutor = Executors.newSingleThreadScheduledExecutor { runnable ->
        Thread(runnable, "samo-downloads-io")
    }

    enum class Status {
        Queued,
        Downloading,
        Completed,
        Failed,
        Canceled;

        fun toWire(): String = name.lowercase()

        companion object {
            fun fromWire(raw: String?): Status =
                values().firstOrNull { it.toWire() == raw?.lowercase() } ?: Queued
        }
    }

    data class Collection(
        val id: String,
        val sourceId: String,
        val title: String,
        val type: String,
        val subtitle: String? = null,
        val artworkUrl: String? = null,
        val artworkImageId: String? = null,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("id", id)
            .put("sourceId", sourceId)
            .put("title", title)
            .put("type", type)
            .also { obj ->
                subtitle?.let { obj.put("subtitle", it) }
                artworkUrl?.let { obj.put("artworkUrl", it) }
                artworkImageId?.let { obj.put("artworkImageId", it) }
            }

        fun toMap(): WritableMap = Arguments.createMap().apply {
            putString("id", id)
            putString("sourceId", sourceId)
            putString("title", title)
            putString("type", type)
            subtitle?.let { putString("subtitle", it) }
            artworkUrl?.let { putString("artworkUrl", it) }
            artworkImageId?.let { putString("artworkImageId", it) }
        }

        companion object {
            fun fromJson(json: JSONObject): Collection = Collection(
                id = json.getString("id"),
                sourceId = json.getString("sourceId"),
                title = json.getString("title"),
                type = json.getString("type"),
                subtitle = json.optStringOrNull("subtitle"),
                artworkUrl = json.optStringOrNull("artworkUrl"),
                artworkImageId = json.optStringOrNull("artworkImageId"),
            )
        }
    }

    data class AudiobookSegment(
        val index: Int,
        val startOffsetSeconds: Double,
        val durationSeconds: Double? = null,
    ) {
        fun toJson(): JSONObject = JSONObject()
            .put("index", index)
            .put("startOffsetSeconds", startOffsetSeconds)
            .also { obj -> durationSeconds?.let { obj.put("durationSeconds", it) } }

        fun toMap(): WritableMap = Arguments.createMap().apply {
            putInt("index", index)
            putDouble("startOffsetSeconds", startOffsetSeconds)
            durationSeconds?.let { putDouble("durationSeconds", it) }
        }

        companion object {
            fun fromJson(json: JSONObject): AudiobookSegment = AudiobookSegment(
                index = json.optInt("index", 0),
                startOffsetSeconds = json.optDouble("startOffsetSeconds", 0.0),
                durationSeconds = json.optDoubleOrNull("durationSeconds"),
            )
        }
    }

    data class Entry(
        val id: String,
        val trackId: String,
        val title: String,
        val sourceUrl: String,
        val collection: Collection,
        val status: Status,
        val enqueuedAt: Long,
        val trackSubtitle: String? = null,
        val audiobookSegment: AudiobookSegment? = null,
        val localUri: String? = null,
        val bytesDownloaded: Long? = null,
        val totalBytes: Long? = null,
        val progress: Double? = null,
        val completedAt: Long? = null,
        val errorMessage: String? = null,
        // Auth context for token freshness: a queued entry can outlive its
        // sourceUrl's stream token by hours, so the WORKER re-freshens the
        // token at transfer time (and once more on a 401) — exactly like the
        // player's data source does. Without these, every download enqueued
        // from mirror-hydrated URLs after a long session 401'd forever.
        val serverUrl: String? = null,
        val serverBearer: String? = null,
        // Who retired this row. Only the user's own cancel sets it, so the
        // recovery sweep can tell "I don't want this" from the cancellations
        // errors used to produce — see [SamoDownloadRecovery].
        val canceledByUser: Boolean = false,
        // What the transfer concluded about the failure it ended on: false
        // only for the HTTP answers that can never become a success. Failures
        // the sweep must not chase are the ones that make it a nuisance.
        val failureRecoverable: Boolean = true,
        // Automatic attempts the sweep has already spent, and when this row
        // last broke. Together they are the backoff: without the counter a
        // dead server is retried every half hour forever, and without the
        // stamp the first retry lands before the cause has had any chance to
        // clear. Reset on completion and on a retry the user asked for.
        val recoveryAttempts: Int = 0,
        val lastFailureAt: Long? = null,
        // Parked because the device holds no usable session for this entry's
        // server: signed out of it, or the server refused the token it holds.
        // Only ever true on a Queued row. The pump leaves it alone, and the
        // next session for its server puts it back in the queue — see
        // [markWaitingForSignIn] and [resumeWaitingForSignIn].
        val waitingForSignIn: Boolean = false,
        // Put here by us and not by a tap: a song a downloaded playlist gained,
        // or one whose file went missing. Goes after what the user asked for,
        // and only over unmetered networks.
        val automatic: Boolean = false,
        // The user took this one song out of a downloaded playlist. Kept, unseen,
        // so that topping the playlist up does not bring it back.
        val removedByUser: Boolean = false,
    ) {
        /** One song of one collection: what a download is a download of. */
        val slot: Triple<String, String, String>
            get() = Triple(collection.sourceId, collection.id, trackId)


        /** Which session this entry's transfer belongs to. Resolved when it
         *  runs, never taken from [serverBearer] — see [SamoSessionCredentials]. */
        val credentialClaim: SamoSessionCredentials.Claim
            get() = SamoSessionCredentials.Claim(
                connectionKey = collection.sourceId,
                serverUrl = serverUrl,
                credential = serverBearer,
                resourceUrl = sourceUrl,
            )

        /** [toJson] as it stands in the registry file. Made once: a row never
         *  changes, a change is another row, and the whole registry is written
         *  out about every second for as long as a library is downloading. */
        val saved: String by lazy(LazyThreadSafetyMode.PUBLICATION) { toJson().toString() }

        fun toJson(): JSONObject = JSONObject()
            .put("id", id)
            .put("trackId", trackId)
            .put("title", title)
            .put("sourceUrl", sourceUrl)
            .put("collection", collection.toJson())
            .put("status", status.toWire())
            .put("enqueuedAt", enqueuedAt)
            .also { obj ->
                trackSubtitle?.let { obj.put("trackSubtitle", it) }
                audiobookSegment?.let { obj.put("audiobookSegment", it.toJson()) }
                localUri?.let { obj.put("localUri", it) }
                bytesDownloaded?.let { obj.put("bytesDownloaded", it) }
                totalBytes?.let { obj.put("totalBytes", it) }
                progress?.let { obj.put("progress", it) }
                completedAt?.let { obj.put("completedAt", it) }
                errorMessage?.let { obj.put("errorMessage", it) }
                serverUrl?.let { obj.put("serverUrl", it) }
                serverBearer?.let { obj.put("serverBearer", it) }
                if (canceledByUser) obj.put("canceledByUser", true)
                if (!failureRecoverable) obj.put("failureRecoverable", false)
                if (recoveryAttempts > 0) obj.put("recoveryAttempts", recoveryAttempts)
                lastFailureAt?.let { obj.put("lastFailureAt", it) }
                if (waitingForSignIn) obj.put("waitingForSignIn", true)
                if (automatic) obj.put("automatic", true)
                if (removedByUser) obj.put("removedByUser", true)
            }

        fun toMap(): WritableMap = Arguments.createMap().apply {
            putString("id", id)
            putString("trackId", trackId)
            putString("title", title)
            putString("sourceUrl", sourceUrl)
            putMap("collection", collection.toMap())
            putString("status", status.toWire())
            putDouble("enqueuedAt", enqueuedAt.toDouble())
            trackSubtitle?.let { putString("trackSubtitle", it) }
            audiobookSegment?.let { putMap("audiobookSegment", it.toMap()) }
            localUri?.let { putString("localUri", it) }
            bytesDownloaded?.let { putDouble("bytesDownloaded", it.toDouble()) }
            totalBytes?.let { putDouble("totalBytes", it.toDouble()) }
            progress?.let { putDouble("progress", it) }
            completedAt?.let { putDouble("completedAt", it.toDouble()) }
            errorMessage?.let { putString("errorMessage", it) }
            if (waitingForSignIn) putBoolean("waitingForSignIn", true)
        }

        companion object {
            fun fromJson(json: JSONObject): Entry = Entry(
                id = json.getString("id"),
                trackId = json.getString("trackId"),
                title = json.getString("title"),
                sourceUrl = json.getString("sourceUrl"),
                collection = Collection.fromJson(json.getJSONObject("collection")),
                status = Status.fromWire(json.optStringOrNull("status")),
                enqueuedAt = json.optLong("enqueuedAt", System.currentTimeMillis()),
                trackSubtitle = json.optStringOrNull("trackSubtitle"),
                audiobookSegment = json.optJSONObject("audiobookSegment")?.let(AudiobookSegment::fromJson),
                localUri = json.optStringOrNull("localUri"),
                bytesDownloaded = json.optLongOrNull("bytesDownloaded"),
                totalBytes = json.optLongOrNull("totalBytes"),
                progress = json.optDoubleOrNull("progress"),
                completedAt = json.optLongOrNull("completedAt"),
                errorMessage = json.optStringOrNull("errorMessage"),
                serverUrl = json.optStringOrNull("serverUrl"),
                serverBearer = json.optStringOrNull("serverBearer"),
                // Absent on every registry written before the sweep existed.
                // Reading that as "not the user's doing" is deliberate: those
                // are the stranded rows this whole mechanism is for, including
                // the ones a system stop recorded as a cancellation back when
                // the two were indistinguishable.
                canceledByUser = json.optBoolean("canceledByUser", false),
                failureRecoverable = json.optBoolean("failureRecoverable", true),
                recoveryAttempts = json.optInt("recoveryAttempts", 0),
                lastFailureAt = json.optLongOrNull("lastFailureAt"),
                waitingForSignIn = json.optBoolean("waitingForSignIn", false),
                automatic = json.optBoolean("automatic", false),
                removedByUser = json.optBoolean("removedByUser", false),
            )
        }
    }

    // ---------------- State ----------------

    /** The registry as of its last change. Never modified once published. */
    private class Published(val rows: Map<String, Entry>) {
        val visible: List<Entry> by lazy { rows.values.filter { !it.removedByUser } }
        val completedByTrack: Map<String, List<Entry>> by lazy {
            rows.values
                .filter { it.status == Status.Completed && !it.localUri.isNullOrBlank() }
                .groupBy { it.trackId }
        }
    }

    @Volatile private var published: Published? = null

    // Everything from here to [stopRequested] belongs to the IO thread.
    private val rows = LinkedHashMap<String, Entry>()
    private var dirty = false
    private var persistPending = false
    private var notifyPending = false
    private var notifiedAt = 0L

    // The registry as listeners last heard it, so a notification carries only
    // what moved since.
    private var lastNotified: Map<String, Entry> = emptyMap()

    /** Rows a transfer is working on right now, and the song each one's file
     *  is for: a cancelled transfer winding down still holds its file. */
    private val active = HashMap<String, Triple<String, String, String>>()
    private val strikes = HashMap<String, Int>()
    private val notBefore = HashMap<String, Long>()

    private var queueRunning = false
    private var queueRequested = false
    private var queueRanBefore = false

    /** Transfers the user has cancelled or removed, until they wind down. */
    private val stopRequested: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** Nudges a running queue that is waiting for something to do. */
    internal val wake = Channel<Unit>(Channel.CONFLATED)

    /** Rows added or changed, and ids gone, since the previous notification. */
    internal data class Change(val upserts: List<Entry>, val removedIds: List<String>)

    internal fun diff(previous: Map<String, Entry>, next: List<Entry>): Change {
        val nextIds = next.mapTo(HashSet(next.size)) { it.id }
        return Change(
            upserts = next.filter { previous[it.id] != it },
            removedIds = previous.keys.filter { it !in nextIds },
        )
    }

    internal fun interface Listener {
        fun onChanged(change: Change)
    }
    private val listeners = mutableSetOf<Listener>()

    // ---------------- Reading ----------------

    private fun current(context: Context): Published =
        published ?: callOnIo(context) { published!! }

    fun list(context: Context): List<Entry> = current(context).visible

    /**
     * Where this song's downloaded file is, or null. Any playlist's or album's
     * copy will do. A row filed under an older name for the same server counts
     * too: the track's id is the same.
     */
    fun localUriForTrack(context: Context, trackId: String, sourceId: String): String? {
        val copies = current(context).completedByTrack[trackId] ?: return null
        return (copies.filter { it.collection.sourceId == sourceId } + copies)
            .firstNotNullOfOrNull { entry -> entry.localUri?.takeIf(::mayExist) }
    }

    /** False only when the file is certainly gone. An SD card file is taken at
     *  its word here; opening it is what tells. */
    private fun mayExist(uri: String): Boolean = fileAt(uri)?.exists() ?: true

    /**
     * False when this finished download has no file, or its file holds less
     * than went into it, as a phone that lost power before its disk caught up
     * can leave one. Files on the card are for JS to hold against the card.
     */
    private fun holdsItsFile(entry: Entry): Boolean {
        val uri = entry.localUri ?: return false
        return fileAt(uri)?.let { holds(it, entry.bytesDownloaded) } ?: true
    }

    /** A file that is not there has no bytes either. */
    internal fun holds(file: File, bytes: Long?): Boolean =
        file.length().let { it > 0 && it >= (bytes ?: 0L) }

    private fun fileAt(uri: String): File? =
        if (uri.startsWith("file://")) android.net.Uri.parse(uri).path?.let(::File) else null

    /** Changes only. A new listener reads [list] for its starting point, after
     *  subscribing, so nothing can fall between the two. */
    internal fun subscribe(listener: Listener): () -> Unit {
        synchronized(listeners) { listeners.add(listener) }
        return {
            synchronized(listeners) { listeners.remove(listener) }
        }
    }

    fun toWritableArray(entries: List<Entry>): WritableArray {
        val array = Arguments.createArray()
        for (entry in entries) {
            array.pushMap(entry.toMap())
        }
        return array
    }

    // ---------------- What the user asks for ----------------

    fun init(context: Context) {
        runOnIo(context) { app ->
            refile(app)
            refetchMissing(app)
            topUpInternal(app)
            sweepInternal()
            requestQueue(app, now = true)
        }
        SamoDownloadRecoveryWorker.schedule(context.applicationContext)
    }

    /** Queues [inputs] together, in this order. Returns the rows as they now
     *  stand: for a song already downloaded or on its way, the one it has. */
    fun enqueue(context: Context, inputs: List<Entry>): List<Entry> =
        callOnIo(context) { app -> enqueueOnIo(app, inputs) }

    /** [enqueue] without waiting for the IO thread: [done] runs on it. For the
     *  React bridge, whose one native-modules thread every module shares. */
    fun enqueueAsync(context: Context, inputs: List<Entry>, done: (Result<List<Entry>>) -> Unit) {
        val work = task(context) { app -> enqueueOnIo(app, inputs) }
        ioExecutor.execute { done(runCatching { work() }) }
    }

    private fun enqueueOnIo(app: Context, inputs: List<Entry>): List<Entry> {
        val bySlot = rows.values.groupBy { it.slot }.toMutableMap()
        val resolved = inputs.map { input ->
            enqueueInternal(input, bySlot[input.slot].orEmpty()).also { bySlot[it.slot] = listOf(it) }
        }
        requestQueue(app)
        return resolved
    }

    private fun enqueueInternal(input: Entry, inSlot: List<Entry>): Entry {
        inSlot.firstOrNull { it.status in ACTIVE_OR_COMPLETED && !it.removedByUser }?.let { existing ->
            if (!existing.automatic || existing.status != Status.Queued) return existing
            // Asked for by hand now, so it no longer waits its turn or for Wi-Fi.
            return existing.copy(automatic = false).also { put(it) }
        }
        // What is left of an earlier try at the same song.
        inSlot.forEach { rows.remove(it.id) }
        val entry = input.copy(
            id = input.id.ifBlank { buildEntryId() },
            status = Status.Queued,
            enqueuedAt = if (input.enqueuedAt > 0) input.enqueuedAt else System.currentTimeMillis(),
        )
        put(entry)
        return entry
    }

    fun cancel(context: Context, id: String) = runOnIo(context) { app ->
        val entry = rows[id]?.takeIf { it.status != Status.Completed } ?: return@runOnIo
        stopTransfer(id)
        put(
            entry.copy(
                status = Status.Canceled,
                progress = null,
                canceledByUser = true,
                waitingForSignIn = false,
            ),
        )
        deletePartialFor(app, entry)
    }

    fun remove(context: Context, id: String) = runOnIo(context) { app ->
        val entry = rows[id] ?: return@runOnIo
        stopTransfer(id)
        dropFiles(app, entry)
        val playlist = rows.values.filter {
            it.collection.type == PLAYLIST &&
                it.collection.id == entry.collection.id &&
                it.collection.sourceId == entry.collection.sourceId
        }
        when {
            entry.collection.type == PLAYLIST && playlist.any { it.id != id && !it.removedByUser } ->
                put(
                    entry.copy(
                        status = Status.Canceled,
                        localUri = null,
                        bytesDownloaded = null,
                        progress = null,
                        canceledByUser = true,
                        removedByUser = true,
                    ),
                )
            // The last song of the playlist: it is not a downloaded playlist any
            // more, and there is nothing left to remember about it.
            entry.collection.type == PLAYLIST -> playlist.forEach { rows.remove(it.id) }
            else -> rows.remove(id)
        }
        changed()
    }

    fun clearAll(context: Context) = runOnIo(context) { app ->
        val all = rows.values.toList()
        active.keys.forEach(::stopTransfer)
        rows.clear()
        all.forEach { dropFiles(app, it) }
        changed()
    }

    fun retry(context: Context, id: String) = runOnIo(context) { app ->
        rows[id]?.let { put(it.requeued()) }
        requestQueue(app, now = true)
    }

    fun retryAllFailed(context: Context) = runOnIo(context) { app ->
        rows.values.filter { it.status == Status.Failed }.forEach { put(it.requeued()) }
        requestQueue(app, now = true)
    }

    /** Back in the queue with a clean slate, as after a tap on Retry. */
    private fun Entry.requeued(): Entry {
        strikes.remove(id)
        notBefore.remove(id)
        return copy(
            status = Status.Queued,
            progress = null,
            errorMessage = null,
            canceledByUser = false,
            failureRecoverable = true,
            recoveryAttempts = 0,
            lastFailureAt = null,
            waitingForSignIn = false,
        )
    }

    // ---------------- Keeping the promises ----------------

    /** The network or the server may be back: do not wait out a retry timer. */
    fun resume(context: Context) = runOnIo(context) { app ->
        notBefore.clear()
        requestQueue(app, now = true)
    }

    /** The device's sessions changed ([SamoSessionCredentials.onSessionsChanged]):
     *  rows parked for want of one go back in the queue, and so do those that
     *  broke on a dead token. */
    fun resumeWaitingForSignIn(context: Context) = runOnIo(context) { app ->
        val sessions = SamoAuthMirror.sessions(app)
        rows.values
            .filter { it.waitingForSignIn && it.status == Status.Queued }
            .filter {
                val session = SamoSessionCredentials.resolve(it.credentialClaim, sessions)
                session is SamoSessionCredentials.Resolution.Usable
            }
            .forEach { put(it.copy(waitingForSignIn = false)) }
        refile(app)
        sweepInternal()
        topUpInternal(app)
        requestQueue(app)
    }

    /** Puts failed downloads whose time has come back in the queue
     *  ([SamoDownloadRecovery] says which). Returns how many. */
    internal fun sweepRecoverable(context: Context): Int = callOnIo(context) { app ->
        sweepInternal().also { requestQueue(app) }
    }

    private fun sweepInternal(): Int {
        val now = System.currentTimeMillis()
        val due = rows.values.filter { entry ->
            SamoDownloadRecovery.decide(
                status = entry.status,
                canceledByUser = entry.canceledByUser,
                failureRecoverable = entry.failureRecoverable,
                recoveryAttempts = entry.recoveryAttempts,
                lastFailureAt = entry.lastFailureAt,
                now = now,
            ) is SamoDownloadRecovery.Decision.Requeue
        }
        for (entry in due) {
            put(
                entry.requeued().copy(
                    // Stamped as of this attempt: the next wait is measured from
                    // when we last tried.
                    recoveryAttempts = entry.recoveryAttempts + 1,
                    lastFailureAt = now,
                ),
            )
        }
        return due.size
    }

    /**
     * Queues the songs each downloaded playlist has in the library but not
     * here: added since, or lost. Albums are left alone, because downloading a
     * single song files it under its album.
     */
    fun topUpPlaylists(context: Context) = runOnIo(context) { app ->
        if (topUpInternal(app) > 0) requestQueue(app)
    }

    private fun topUpInternal(app: Context): Int {
        val playlists = rows.values
            .filter { it.collection.type == PLAYLIST }
            .groupBy { it.collection.sourceId to it.collection.id }
        var added = 0
        for (held in playlists.values) {
            val known = held.firstOrNull { !it.removedByUser } ?: continue
            val connection = SamoSessionCredentials.connectionFor(app, known.credentialClaim) ?: continue
            val missing = missingSongs(
                held,
                SamoCatalogDb.playlistSongs(app, connection.key, known.collection.id),
            )
            for (song in missing) {
                val entry = Entry(
                    id = buildEntryId(),
                    trackId = song.id,
                    title = song.title,
                    trackSubtitle = song.artist,
                    sourceUrl = SamoNativeStreamUrl.buildMusicTrackStreamUrl(connection.url, song.id, ""),
                    collection = known.collection,
                    status = Status.Queued,
                    enqueuedAt = System.currentTimeMillis(),
                    serverUrl = connection.url,
                    serverBearer = connection.credential,
                    automatic = true,
                )
                put(entry)
                added++
            }
        }
        if (added > 0) Log.i(TAG, "queued $added song(s) missing from downloaded playlists")
        return added
    }

    /** A song that has a row of any kind is not missing: it is downloaded, on
     *  its way, being retried, or the user took it out. */
    internal fun missingSongs(
        held: List<Entry>,
        songs: List<SamoCatalogDb.Song>,
    ): List<SamoCatalogDb.Song> {
        val known = held.mapTo(HashSet()) { it.trackId }
        return songs.filter { known.add(it.id) }
    }

    /**
     * A server used to be filed under its address and is now filed under its
     * identity. What was downloaded before that was looked for under the new
     * name, not found, and streamed.
     */
    private fun refile(app: Context) {
        val sessions = SamoAuthMirror.loadSamo(app)
        val moves = refiled(rows.values.toList()) { entry ->
            SamoSessionCredentials.match(entry.credentialClaim, sessions)?.key
        }
        moves.dropped.forEach { entry ->
            rows.remove(entry.id)
            dropFiles(app, entry)
        }
        moves.moved.forEach(::put)
        if (moves.moved.isNotEmpty()) Log.i(TAG, "refiled ${moves.moved.size} download(s) under their server's name")
    }

    internal data class Refiled(val moved: List<Entry>, val dropped: List<Entry>)

    /** The rows whose server goes by another key now, and the ones that turn out
     *  to be the same download twice. */
    internal fun refiled(entries: List<Entry>, keyOf: (Entry) -> String?): Refiled {
        val (stale, settled) = entries.partition { entry ->
            keyOf(entry).let { it != null && it != entry.collection.sourceId }
        }
        val bySlot = settled.associateByTo(HashMap()) { it.slot }
        val moved = ArrayList<Entry>()
        val dropped = ArrayList<Entry>()
        for (entry in stale) {
            val next = entry.copy(collection = entry.collection.copy(sourceId = keyOf(entry)!!))
            val twin = bySlot[next.slot]
            if (twin != null && (twin.status == Status.Completed || next.status != Status.Completed)) {
                dropped.add(entry)
                continue
            }
            if (twin != null && !moved.remove(twin)) dropped.add(twin)
            bySlot[next.slot] = next
            moved.add(next)
        }
        return Refiled(moved, dropped)
    }

    private fun refetchMissing(app: Context) {
        val gone = rows.values.filter { entry ->
            entry.status == Status.Completed && !holdsItsFile(entry)
        }
        gone.forEach { put(it.lostItsFile()) }
        if (gone.isNotEmpty()) Log.w(TAG, "${gone.size} downloaded file(s) are gone or empty; fetching them again")
    }

    private fun Entry.lostItsFile(): Entry =
        requeued().copy(localUri = null, bytesDownloaded = null, completedAt = null, automatic = true)

    /** This download with its song at [uri]. Null for one that is not to have a
     *  file, or whose transfer is under way and will bring its own. */
    internal fun Entry.foundAt(uri: String, now: Long): Entry? = when (status) {
        Status.Completed -> copy(localUri = uri)
        Status.Queued, Status.Failed -> requeued().copy(
            status = Status.Completed,
            localUri = uri,
            progress = 1.0,
            bytesDownloaded = totalBytes,
            completedAt = now,
            automatic = false,
        )
        else -> null
    }

    /** The player could not open [localUri]. */
    fun reportMissingFile(context: Context, localUri: String) = runOnIo(context) { app ->
        val lost = rows.values.filter { it.localUri == localUri && !holdsItsFile(it) }
        if (lost.isEmpty()) return@runOnIo
        lost.forEach { put(it.lostItsFile()) }
        requestQueue(app)
    }

    /**
     * What JS found by listing the storage folder: rows whose file is not there
     * ([missingIds]), rows with a whole copy under another name or that were
     * waiting to download a song the folder has ([moved], by id),
     * and files whose rows were lost, as after a reinstall.
     */
    fun reconcile(
        context: Context,
        missingIds: List<String>,
        moved: Map<String, String>,
        recovered: List<Entry>,
    ) =
        runOnIo(context) { app ->
            for ((id, localUri) in moved) {
                val entry = rows[id] ?: continue
                val found = entry.foundAt(localUri, System.currentTimeMillis()) ?: continue
                put(found)
                if (entry.status == Status.Completed) dropFiles(app, entry) else deletePartialFor(app, entry)
            }
            missingIds.mapNotNull(rows::get)
                .filter { it.status == Status.Completed }
                .forEach { put(it.lostItsFile()) }
            val taken = rows.values.mapTo(HashSet()) { it.slot }
            recovered.filter { it.id !in rows && taken.add(it.slot) }.forEach(::put)
            topUpInternal(app)
            requestQueue(app)
        }

    /** JS moved a finished file to the SD card. Every playlist that shares the
     *  file follows it. */
    fun patchLocalUri(context: Context, id: String, localUri: String) = runOnIo(context) {
        val old = rows[id]?.localUri ?: return@runOnIo
        rows.values.filter { it.localUri == old }.forEach { put(it.copy(localUri = localUri)) }
    }

    // ---------------- The queue, as its worker sees it ----------------

    internal sealed interface Next {
        data class Transfer(val entry: Entry) : Next
        /** Nothing to start yet. Ask again after this long, or on [wake]. */
        data class Wait(val ms: Long) : Next
        object Nothing : Next
    }

    /** How a transfer ended. */
    internal sealed interface Outcome {
        data class Done(val localUri: String, val bytes: Long) : Outcome
        /** The user cancelled or removed it; the row already says so. */
        object Retired : Outcome
        /** Not its fault: the system stopped the job, the link dropped or the
         *  server is away. Goes on from where it was. */
        data class Interrupted(val bytes: Long, val total: Long?) : Outcome
        /** Signed out of its server, or the server refused the token we hold. */
        data class NoSession(val rejectedCredential: String?) : Outcome
        /** The server answered, badly. May work in a moment. */
        data class Stumbled(val message: String) : Outcome
        /** [recoverable] false: the server says the file is not there. */
        data class Failed(val message: String, val recoverable: Boolean) : Outcome
    }

    /** False when the queue is already being worked on. */
    internal fun startQueue(context: Context): Boolean = callOnIo(context) {
        queueRequested = false
        queueRanBefore = true
        if (queueRunning) return@callOnIo false
        queueRunning = true
        true
    }

    /** [willRestart]: WorkManager runs this job again by itself. */
    internal fun endQueue(context: Context, willRestart: Boolean) = runOnIo(context) { app ->
        queueRunning = false
        queueRequested = willRestart
        if (!willRestart) requestQueue(app)
    }

    internal fun nextTransfer(context: Context): Next = callOnIo(context) { app ->
        val now = SystemClock.elapsedRealtime()
        val metered = SamoNetworkMonitor.isMetered(app)
        // Never two transfers into one file: a song cancelled and asked for
        // again waits for the old transfer, which deletes its file on the way
        // out.
        val busy = active.values.toSet()
        val ready = rows.values.filter {
            it.isReady(metered) && it.id !in active && it.slot !in busy
        }
        val next = ready
            .filter { (notBefore[it.id] ?: 0L) <= now }
            .minWithOrNull(compareBy({ it.automatic }, { it.enqueuedAt }))
        when {
            next != null -> {
                active[next.id] = next.slot
                put(next.copy(status = Status.Downloading, errorMessage = null))
                Next.Transfer(rows.getValue(next.id))
            }
            ready.isNotEmpty() ->
                Next.Wait(ready.minOf { notBefore[it.id] ?: 0L } - now)
            active.isNotEmpty() -> Next.Wait(5_000)
            else -> Next.Nothing
        }
    }

    private fun Entry.isReady(metered: Boolean): Boolean =
        status == Status.Queued && !waitingForSignIn && !(automatic && metered)

    /** True once the user has cancelled or removed what a transfer is fetching. */
    internal fun isRetired(id: String): Boolean = id in stopRequested

    internal fun reportProgress(context: Context, id: String, written: Long, total: Long?) =
        runOnIo(context) {
            val entry = rows[id]?.takeIf { it.status == Status.Downloading } ?: return@runOnIo
            rows[id] = entry.copy(
                bytesDownloaded = written,
                totalBytes = total ?: entry.totalBytes,
                progress = total?.let { written.toDouble() / it },
            )
            // Not worth a write to disk; the next change of status is.
            dirty = true
            scheduleNotify()
        }

    /** Another finished download of the same song, for a second playlist to share. */
    internal fun sharedCopy(context: Context, entry: Entry): Entry? =
        current(context).completedByTrack[entry.trackId]?.firstOrNull {
            it.id != entry.id &&
                it.collection.sourceId == entry.collection.sourceId &&
                holdsItsFile(it)
        }

    internal fun finishTransfer(context: Context, id: String, outcome: Outcome) =
        runOnIo(context) { app ->
            active.remove(id)
            val retired = stopRequested.remove(id)
            // A cancel or a remove that landed meanwhile wins outright.
            val entry = rows[id]?.takeIf { it.status == Status.Downloading && !retired }
            if (entry == null) {
                requestQueue(app)
                return@runOnIo
            }
            when (outcome) {
                is Outcome.Retired -> put(entry.copy(status = Status.Queued))
                is Outcome.Done -> put(
                    entry.requeued().copy(
                        status = Status.Completed,
                        bytesDownloaded = outcome.bytes,
                        totalBytes = outcome.bytes,
                        progress = 1.0,
                        localUri = outcome.localUri,
                        completedAt = System.currentTimeMillis(),
                        automatic = false,
                    ),
                )
                is Outcome.Interrupted -> put(
                    entry.copy(
                        status = Status.Queued,
                        bytesDownloaded = outcome.bytes,
                        totalBytes = outcome.total ?: entry.totalBytes,
                    ),
                )
                is Outcome.NoSession -> {
                    // A session may have arrived since the worker looked, and its
                    // resume pass may have run already. Look again here, so the
                    // row cannot park just after the event that would wake it.
                    val session = SamoSessionCredentials.resolve(app, entry.credentialClaim)
                        as? SamoSessionCredentials.Resolution.Usable
                    val waits = session == null || session.credential == outcome.rejectedCredential
                    put(entry.copy(status = Status.Queued, waitingForSignIn = waits))
                }
                is Outcome.Stumbled -> {
                    val count = (strikes[id] ?: 0) + 1
                    if (count >= MAX_STRIKES) {
                        put(entry.failed(outcome.message, recoverable = true))
                    } else {
                        strikes[id] = count
                        notBefore[id] = SystemClock.elapsedRealtime() + STRIKE_DELAY_MS * count
                        put(entry.copy(status = Status.Queued))
                    }
                }
                is Outcome.Failed -> put(entry.failed(outcome.message, outcome.recoverable))
            }
            requestQueue(app)
        }

    private fun Entry.failed(message: String, recoverable: Boolean): Entry {
        strikes.remove(id)
        return copy(
            status = Status.Failed,
            errorMessage = message,
            failureRecoverable = recoverable,
            lastFailureAt = System.currentTimeMillis(),
        )
    }

    /** On the IO thread: make sure somebody is working on the queue. [now]
     *  also cuts short a retry WorkManager is waiting out. */
    private fun requestQueue(app: Context, now: Boolean = false) {
        if (rows.values.none { it.isReady(metered = false) }) return
        if (queueRunning) {
            wake.trySend(Unit)
            return
        }
        val metered = SamoNetworkMonitor.isMetered(app)
        if (rows.values.none { it.isReady(metered) }) {
            // Only our own errands left, and the link is paid by the byte.
            WorkManager.getInstance(app).enqueueUniqueWork(
                QUEUE_WORK_WIFI,
                ExistingWorkPolicy.KEEP,
                queueRequest(NetworkType.UNMETERED),
            )
            return
        }
        if (queueRequested && !now) return
        queueRequested = true
        // A job that has just run dry still counts as running to WorkManager for
        // a moment, and KEEP would drop this request behind it.
        val policy = if (queueRanBefore && !now) {
            ExistingWorkPolicy.APPEND_OR_REPLACE
        } else {
            ExistingWorkPolicy.REPLACE
        }
        WorkManager.getInstance(app)
            .enqueueUniqueWork(QUEUE_WORK, policy, queueRequest(NetworkType.CONNECTED))
    }

    private fun queueRequest(network: NetworkType) =
        OneTimeWorkRequestBuilder<SamoDownloadWorker>()
            .setInputData(
                workDataOf(SamoDownloadWorker.WIFI_ONLY to (network == NetworkType.UNMETERED)),
            )
            .setConstraints(Constraints.Builder().setRequiredNetworkType(network).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()

    // ---------------- Files ----------------

    internal fun localFileForEntry(context: Context, entry: Entry): File {
        val collectionDir = File(
            File(downloadsRoot(context), sanitizeForPath(entry.collection.sourceId)),
            sanitizeForPath(entry.collection.id),
        )
        collectionDir.mkdirs()
        return File(collectionDir, sanitizeForPath(entry.trackId) + ".audio")
    }

    internal fun partialFileForEntry(context: Context, entry: Entry): File =
        File(localFileForEntry(context, entry).path + ".part")

    fun downloadsRootUri(context: Context): String =
        "file://${downloadsRoot(context).absolutePath}/"

    private fun downloadsRoot(context: Context): File =
        File(context.filesDir, "samo-downloads").also { it.mkdirs() }

    private fun deletePartialFor(context: Context, entry: Entry) {
        partialFileForEntry(context, entry).delete()
    }

    /** Deletes what [entry] holds, unless another playlist plays from the same
     *  file. SD card files are JS's to delete. */
    private fun dropFiles(context: Context, entry: Entry) {
        deletePartialFor(context, entry)
        val uri = entry.localUri ?: return
        if (rows.values.none { it.id != entry.id && it.localUri == uri }) fileAt(uri)?.delete()
    }

    // ---------------- Internals ----------------

    /** On the IO thread. */
    private fun put(entry: Entry) {
        rows[entry.id] = entry
        changed()
    }

    private fun changed() {
        dirty = true
        schedulePersist()
        scheduleNotify()
    }

    private fun stopTransfer(id: String) {
        if (id in active) stopRequested.add(id)
    }

    private fun <T> task(context: Context, block: (Context) -> T): () -> T = {
        val app = context.applicationContext
        ensureLoaded(app)
        try {
            block(app)
        } finally {
            if (dirty) {
                dirty = false
                published = Published(LinkedHashMap(rows))
            }
        }
    }

    private fun runOnIo(context: Context, block: (Context) -> Unit) {
        val task = task(context, block)
        ioExecutor.execute {
            try {
                task()
            } catch (error: Exception) {
                Log.w(TAG, "registry change failed", error)
            }
        }
    }

    private fun <T> callOnIo(context: Context, block: (Context) -> T): T =
        ioExecutor.submit(Callable(task(context, block))).get()

    private lateinit var registryFile: File

    private fun ensureLoaded(app: Context) {
        if (published != null) return
        registryFile = File(app.filesDir, REGISTRY_FILE)
        if (registryFile.exists()) {
            try {
                val array = JSONArray(registryFile.readText(Charsets.UTF_8))
                for (i in 0 until array.length()) {
                    val json = array.optJSONObject(i) ?: continue
                    runCatching { Entry.fromJson(json) }
                        .onSuccess { entry ->
                            // Whatever was mid-transfer lost its worker with the
                            // process.
                            rows[entry.id] = if (entry.status == Status.Downloading) {
                                entry.copy(status = Status.Queued)
                            } else {
                                entry
                            }
                        }
                        .onFailure { Log.w(TAG, "skipping malformed entry: ${it.message}") }
                }
            } catch (error: Exception) {
                // Kept, not overwritten by the empty list this leaves us with:
                // it is the only record of what the files on disk are.
                val aside = File(registryFile.path + ".unreadable")
                registryFile.renameTo(aside)
                Log.e(TAG, "the registry cannot be read; kept as ${aside.name}", error)
            }
        }
        published = Published(LinkedHashMap(rows))
        lastNotified = published!!.visible.associateBy { it.id }
    }

    private fun schedulePersist() {
        if (persistPending) return
        persistPending = true
        // Debounced so a burst of changes (a whole album queued) is one write.
        ioExecutor.schedule({
            persistPending = false
            try {
                // Written aside, synced and renamed: a process killed or a
                // phone switched off halfway through would otherwise leave no
                // list at all. One row at a time: the whole list built as one
                // string was megabytes of garbage at every save, and a library
                // downloading saves about every second.
                val pending = File(registryFile.path + ".tmp")
                FileOutputStream(pending).use { stream ->
                    val out = stream.bufferedWriter(Charsets.UTF_8)
                    out.write("[")
                    var first = true
                    for (row in rows.values) {
                        if (!first) out.write(",")
                        first = false
                        out.write(row.saved)
                    }
                    out.write("]")
                    out.flush()
                    stream.fd.sync()
                }
                if (!pending.renameTo(registryFile)) throw IOException("rename failed")
            } catch (error: Exception) {
                Log.w(TAG, "could not persist registry", error)
            }
        }, REGISTRY_PERSIST_DEBOUNCE_MS, TimeUnit.MILLISECONDS)
    }

    private fun scheduleNotify() {
        if (notifyPending) return
        notifyPending = true
        val sinceLast = System.nanoTime() / 1_000_000 - notifiedAt
        val delay = maxOf(LISTENER_NOTIFY_DELAY_MS, LISTENER_NOTIFY_INTERVAL_MS - sinceLast)
        ioExecutor.schedule({
            notifyPending = false
            notifiedAt = System.nanoTime() / 1_000_000
            val visible = rows.values.filter { !it.removedByUser }
            val change = diff(lastNotified, visible)
            lastNotified = visible.associateBy { it.id }
            if (change.upserts.isNotEmpty() || change.removedIds.isNotEmpty()) {
                for (listener in synchronized(listeners) { listeners.toList() }) {
                    try {
                        listener.onChanged(change)
                    } catch (error: Exception) {
                        Log.w(TAG, "listener failed", error)
                    }
                }
            }
        }, delay, TimeUnit.MILLISECONDS)
    }

    private fun buildEntryId(): String =
        "dl-${System.currentTimeMillis()}-${UUID.randomUUID().toString().take(8)}"

    private const val PLAYLIST = "playlist"
    private val ACTIVE_OR_COMPLETED = setOf(Status.Queued, Status.Downloading, Status.Completed)

    private fun sanitizeForPath(value: String): String =
        value.replace(Regex("[^a-zA-Z0-9._-]+"), "_").take(80).ifBlank { "item" }
}

private fun JSONObject.optStringOrNull(key: String): String? {
    if (!has(key) || isNull(key)) return null
    val value = optString(key)
    return value.ifBlank { null }
}

private fun JSONObject.optLongOrNull(key: String): Long? {
    if (!has(key) || isNull(key)) return null
    return optLong(key)
}

private fun JSONObject.optDoubleOrNull(key: String): Double? {
    if (!has(key) || isNull(key)) return null
    val value = optDouble(key, Double.NaN)
    return if (value.isNaN()) null else value
}
