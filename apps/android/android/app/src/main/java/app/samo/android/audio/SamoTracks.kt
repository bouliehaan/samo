package app.samo.android.audio

import android.content.Context
import android.net.Uri
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.datasource.okhttp.OkHttpDataSource
import com.facebook.react.bridge.ReadableMap
import java.io.File
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.Call

/**
 * Which song or episode a stream is, whatever address or token its URL carries.
 * Travels with the player's media item as its cache key.
 */
internal data class SamoTrackKey(val kind: String, val sourceId: String, val trackId: String) {
    override fun toString() = "$kind|$sourceId|$trackId"

    companion object {
        private val KINDS = setOf("music-track", "podcast-episode")

        /** Null for anything that is not one whole file on a samo server: radio, books. */
        fun of(item: Map<String, Any?>): SamoTrackKey? = of { item[it] as? String }

        fun of(item: ReadableMap): SamoTrackKey? = of { item.getOptionalString(it) }

        private fun of(field: (String) -> String?): SamoTrackKey? {
            val kind = field("samoProgressKind")
            val trackId = field("samoProgressTargetId")
            if (kind == null || kind !in KINDS || trackId.isNullOrBlank()) return null
            return SamoTrackKey(kind, field("contentSourceId") ?: "", trackId)
        }

        fun parse(key: String?): SamoTrackKey? {
            val parts = key?.split('|') ?: return null
            return if (parts.size == 3 && parts[0] in KINDS) {
                SamoTrackKey(parts[0], parts[1], parts[2])
            } else {
                null
            }
        }
    }
}

/**
 * The one answer to "where do this song's bytes come from", asked each time the
 * player opens it: the downloaded file, else [SamoTrackStore], which fetches it
 * whole. Asking then, and not when the queue was built, is what lets a song that
 * finished downloading an hour into the queue play from the phone.
 */
@UnstableApi
internal object SamoTracks {
    private const val TAG = "SamoTracks"
    private const val MAX_STORE_BYTES = 1024L * 1024 * 1024
    private const val LEAVE_FREE_BYTES = 500L * 1024 * 1024

    /** Songs fetched past the current one. About an evening walk's worth. */
    private const val SONGS_AHEAD = 10
    private const val SONGS_AHEAD_METERED = 2

    /** About 20 minutes of a podcast, or any one song. */
    private const val METERED_LEAD_BYTES = 40L * 1024 * 1024

    @Volatile private var store: SamoTrackStore? = null
    private val planner = Executors.newSingleThreadExecutor { Thread(it, "samo-track-plan") }

    fun store(context: Context): SamoTrackStore = store ?: synchronized(this) {
        store ?: run {
            val app = context.applicationContext
            // Not the cache directory: the system empties that whenever it likes,
            // the song being played included. This is kept small instead.
            val directory = File(app.noBackupFilesDir, "samo-tracks")
            SamoTrackStore(
                directory = directory,
                upstream = NetworkUpstream(app),
                capacityBytes = {
                    val used = directory.listFiles().orEmpty().sumOf { it.length() }
                    ((directory.usableSpace + used - LEAVE_FREE_BYTES) / 4).coerceIn(0, MAX_STORE_BYTES)
                },
            ).also { store = it }
        }
    }

    /** The key a download is played under. Null for books, which the store does
     *  not hold. */
    fun keyFor(entry: SamoDownloads.Entry): SamoTrackKey? = when (entry.collection.type) {
        "audiobook" -> null
        "podcast" -> SamoTrackKey("podcast-episode", entry.collection.sourceId, entry.trackId)
        else -> SamoTrackKey("music-track", entry.collection.sourceId, entry.trackId)
    }

    /** Where this song is on the phone, all of it, or null. */
    fun localUri(context: Context, key: SamoTrackKey): Uri? =
        SamoDownloads.localUriForTrack(context, key.trackId, key.sourceId)?.let(Uri::parse)
            ?: store(context).completeFile(key.toString())?.let(Uri::fromFile)

    /** The server will not give out this song: gone, or not ours to have. */
    fun isRefused(context: Context, key: SamoTrackKey): Boolean =
        store(context).isRefused(key.toString())

    /** The player needs the server to go on with [item]. A song that is slow to
     *  start from the SD card does not, whatever the link is doing. */
    fun awaitsServer(context: Context, item: MediaItem): Boolean {
        val source = item.localConfiguration ?: return false
        val key = SamoTrackKey.parse(source.customCacheKey)
            ?: return source.uri.scheme?.startsWith("http") == true
        return store(context).isAwaited(key.toString())
    }

    /** The player moved: have the store fetch what it is on and what comes next. */
    fun follow(context: Context, player: Player) {
        val app = context.applicationContext
        val upcoming = ArrayList<SamoTrackStore.Wanted>()
        val metered = SamoNetworkMonitor.isMetered(app)
        if (player.playbackState != Player.STATE_IDLE || player.playWhenReady) {
            val timeline = player.currentTimeline
            val window = Timeline.Window()
            var index = player.currentMediaItemIndex
            val count = when {
                !metered -> 1 + SONGS_AHEAD
                player.playWhenReady -> 1 + SONGS_AHEAD_METERED
                else -> 1
            }
            while (index != C.INDEX_UNSET && index < timeline.windowCount && upcoming.size < count) {
                val source = timeline.getWindow(index, window).mediaItem.localConfiguration
                val key = source?.customCacheKey
                if (key == null || upcoming.any { it.key == key }) break
                upcoming.add(SamoTrackStore.Wanted(key, source.uri.toString()))
                index = timeline.getNextWindowIndex(index, player.repeatMode, false)
            }
        }
        planner.execute {
            val missing = upcoming.mapNotNull { song ->
                SamoTrackKey.parse(song.key)
                    ?.takeIf { SamoDownloads.localUriForTrack(app, it.trackId, it.sourceId) == null }
                    ?.let { SamoTrackStore.Wanted(song.key, serverUri(app, it, song.uri)) }
            }
            store(app).setWanted(missing, if (metered) METERED_LEAD_BYTES else Long.MAX_VALUE)
        }
    }

    /** JS puts the downloaded file's own address on a song it knows is on the
     *  phone. Should that file be gone, this is where the server has it. */
    private fun serverUri(context: Context, key: SamoTrackKey, uri: String): String {
        if (uri.startsWith("http")) return uri
        val sessions = SamoAuthMirror.loadSamo(context)
        val server = (sessions.firstOrNull { it.key == key.sourceId } ?: sessions.singleOrNull())
            ?.url ?: return uri
        return if (key.kind == "music-track") {
            SamoNativeStreamUrl.buildMusicTrackStreamUrl(server, key.trackId, "")
        } else {
            SamoNativeStreamUrl.buildPodcastEpisodeStreamUrl(server, key.trackId, "")
        }
    }

    /** The player's source for everything. Only keyed songs take the path above. */
    fun dataSourceFactory(context: Context, network: DataSource.Factory): DataSource.Factory {
        val app = context.applicationContext
        return DataSource.Factory { TrackDataSource(app, network.createDataSource()) }
    }

    private class TrackDataSource(
        private val context: Context,
        private val network: DataSource,
    ) : DataSource {
        private val files = DefaultDataSource.Factory(context).createDataSource()
        private var reader: SamoTrackStore.Reader? = null
        private var delegate: DataSource? = null
        private var uri: Uri? = null
        private var left = C.LENGTH_UNSET.toLong()

        override fun addTransferListener(listener: TransferListener) {
            network.addTransferListener(listener)
            files.addTransferListener(listener)
        }

        override fun open(spec: DataSpec): Long {
            uri = spec.uri
            val key = SamoTrackKey.parse(spec.key) ?: return openWith(network, spec)
            SamoDownloads.localUriForTrack(context, key.trackId, key.sourceId)?.let { local ->
                try {
                    val length = openWith(files, spec.withUri(Uri.parse(local)))
                    // Opened at its end: there is nothing left to read, and that is all.
                    if (length == 0L && spec.position > 0) return length
                    // Unknown is what an SD card says of an empty file.
                    if (length <= 0) throw IOException("Nothing in the file")
                    return length
                } catch (error: Exception) {
                    // Also a SecurityException: the card's folder is ours only
                    // for as long as the user says so.
                    Log.w(TAG, "downloaded file will not open, using the server: $local", error)
                    closeQuietly(files)
                    delegate = null
                    SamoDownloads.reportMissingFile(context, local)
                }
            }
            val remote = serverUri(context, key, spec.uri.toString())
            val opened = store(context).open(key.toString(), remote, spec.position)
                ?: return openWith(network, spec.withUri(Uri.parse(remote)))
            reader = opened
            if (spec.position > opened.totalBytes) {
                throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
            }
            val rest = opened.totalBytes - spec.position
            left = if (spec.length == C.LENGTH_UNSET.toLong()) rest else minOf(rest, spec.length)
            return left
        }

        private fun openWith(source: DataSource, spec: DataSpec): Long {
            delegate = source
            return source.open(spec)
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            delegate?.let { return it.read(buffer, offset, length) }
            val source = reader ?: throw IOException("Not open")
            if (length == 0) return 0
            if (left == 0L) return C.RESULT_END_OF_INPUT
            val read = source.read(buffer, offset, minOf(length.toLong(), left).toInt())
            if (read < 0) return C.RESULT_END_OF_INPUT
            left -= read
            return read
        }

        override fun getUri(): Uri? = delegate?.uri ?: uri

        override fun getResponseHeaders(): Map<String, List<String>> =
            delegate?.responseHeaders ?: emptyMap()

        override fun close() {
            reader?.close()
            reader = null
            val source = delegate
            delegate = null
            uri = null
            source?.close()
        }

        private fun closeQuietly(source: DataSource) {
            try {
                source.close()
            } catch (_: IOException) {
                // It never opened.
            }
        }
    }

    /** The store's bytes: a fresh token and the right address at each open. */
    private class NetworkUpstream(private val context: Context) : SamoTrackStore.Upstream {
        private val client = SamoHttp.stream.newBuilder()
            // A silent connection is replaced sooner than the player would mind.
            .readTimeout(10, TimeUnit.SECONDS)
            .build()

        @Volatile private var call: Call? = null

        private val factory = samoNetworkSourceFactory(
            context,
            OkHttpDataSource.Factory { request -> client.newCall(request).also { call = it } },
        )

        override fun abort() {
            call?.cancel()
        }

        /** The last try did not reach the server. */
        private var lost = false

        override fun open(uri: String, position: Long): SamoTrackStore.Body {
            // Finding out where the server is takes a moment; asking a dead
            // address for a token and then for a song takes half a minute.
            if (lost && !SamoServerAddress.recheck(context)) {
                throw IOException("The server does not answer")
            }
            lost = false
            val spec = DataSpec.Builder().setUri(uri).setPosition(position).build()
            val source = factory.createDataSource()
            val left = try {
                openWithLiveToken(source, spec)
            } catch (error: IOException) {
                source.close()
                val status = (error as? HttpDataSource.InvalidResponseCodeException)?.responseCode
                if (status != null && status in 400..499 && status != 408 && status != 429) {
                    throw SamoTrackStore.RefusedException(error)
                }
                lost = true
                throw error
            }
            return object : SamoTrackStore.Body {
                override val totalBytes = if (left == C.LENGTH_UNSET.toLong()) -1 else position + left
                override fun read(buffer: ByteArray): Int = try {
                    source.read(buffer, 0, buffer.size)
                } catch (error: IOException) {
                    lost = true
                    throw error
                }
                override fun close() = source.close()
            }
        }

        private fun openWithLiveToken(source: DataSource, spec: DataSpec): Long = try {
            source.open(spec)
        } catch (error: HttpDataSource.InvalidResponseCodeException) {
            val session = SamoAuthMirror.loadSamo(context).singleOrNull()
            if (error.responseCode != 401 || session == null) throw error
            // The server restarted and forgot the token we had cached.
            source.close()
            SamoNativeStreamUrl.ensureFreshTokenBlocking(session.url, session.credential, forceFresh = true)
            source.open(spec)
        }
    }
}

/** HTTP with samo's token and address filled in at each open. */
@UnstableApi
internal fun samoNetworkSourceFactory(
    context: Context,
    http: HttpDataSource.Factory,
): DataSource.Factory {
    val plain = DefaultDataSource.Factory(context, http)
    // Direct podcast enclosures fall back onto the server's proxy when their own
    // host fails; inert for every other URL.
    return SamoResolvingDataSource.wrap(context, SamoDirectStreamFallback.wrap(context, plain))
}
