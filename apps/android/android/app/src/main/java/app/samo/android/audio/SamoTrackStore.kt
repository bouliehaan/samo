package app.samo.android.audio

import java.io.Closeable
import java.io.File
import java.io.IOException
import java.io.InterruptedIOException
import java.io.RandomAccessFile
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.thread
import kotlin.concurrent.withLock

/**
 * Streamed songs, kept on disk whole.
 *
 * The player holds about a minute of audio in memory. That used to be all there
 * was, so a minute after the phone left the Wi-Fi the song stopped. Here one
 * thread fetches the song being played from start to finish, then the ones
 * after it, as fast as the link allows, and the player reads from the file as
 * the bytes land. A song is fetched once, over one connection, however often
 * the player opens it, and a finished one plays again with no network at all.
 *
 * A reader waits for bytes that are not here yet for as long as it takes. A
 * dropped link is therefore not an error the player has to recover from: the
 * song goes on by itself when bytes arrive again. Whether to wait or to play
 * something else meanwhile is [SamoPlaybackRecovery]'s decision.
 *
 * Plain JVM code: where bytes come from is [Upstream]'s business.
 */
internal class SamoTrackStore(
    private val directory: File,
    private val upstream: Upstream,
    /** How much the directory may hold. Asked again each time, because it
     *  follows the space left on the device. */
    private val capacityBytes: () -> Long,
    private val retryDelaysMs: List<Long> = listOf(500, 1_000, 2_000, 3_000),
) {
    interface Upstream {
        /** Opens [uri] at [position]. */
        fun open(uri: String, position: Long): Body

        /** Breaks an [open] or a read in progress. Called from other threads. */
        fun abort()
    }

    interface Body : Closeable {
        /** Size of the whole file, or -1 when the server did not say. */
        val totalBytes: Long
        fun read(buffer: ByteArray): Int
    }

    /** Thrown by [Upstream.open] when asking again would get the same answer. */
    class RefusedException(cause: IOException) : IOException(cause.message, cause)

    data class Wanted(val key: String, val uri: String)

    internal class Track(val key: String, val partial: File, val finished: File) {
        var uri = ""
        var total = -1L
        val held = ByteRanges()
        val readers = mutableListOf<Reader>()

        /** The whole file is on disk under its final name. */
        var complete = false

        /** Cannot be kept: no size given, or no room. Play it straight from the network. */
        var bypass = false

        /** The server's definite no. Cleared when the player asks again. */
        var refused: IOException? = null
    }

    private class Job(val track: Track, val position: Long)

    // One lock for all of it. Nothing slow happens while it is held: network and
    // disk both run outside.
    private val lock = ReentrantLock()
    private val changed = lock.newCondition()
    private val tracks = HashMap<String, Track>()
    private var wanted: List<String> = emptyList()
    private var aheadLimit = Long.MAX_VALUE
    private var active: Job? = null
    private var activePosition = 0L
    private var lastByteAt = 0L
    private var busySince = 0L
    private var failures = 0
    private var retryNow = false
    private var fetcher: Thread? = null

    init {
        directory.mkdirs()
        // Which parts of a partial file are real is known only in memory.
        directory.listFiles { file -> file.name.endsWith(PARTIAL) }?.forEach { it.delete() }
    }

    /**
     * What the player is on, first, and what it will want next. Fetched in this
     * order. [aheadLimitBytes] bounds how far past the player the first one may
     * run, for links that are paid by the byte.
     */
    fun setWanted(next: List<Wanted>, aheadLimitBytes: Long = Long.MAX_VALUE) = lock.withLock {
        next.forEach { trackFor(it.key).uri = it.uri }
        wanted = next.map { it.key }
        aheadLimit = aheadLimitBytes
        forgetUnused()
        wake()
    }

    /** A different network: whatever is in flight is on a dead one. */
    fun networkChanged() = lock.withLock {
        failures = 0
        retryNow = true
        if (active != null) upstream.abort()
        changed.signalAll()
    }

    /** The whole file, when it is here. */
    fun completeFile(key: String): File? = fileFor(key, FINISHED).takeIf { it.exists() }

    /** The server has said it will not give out this song. */
    fun isRefused(key: String): Boolean = lock.withLock { tracks[key]?.refused != null }

    /** The player has run out of this song, and only the server has the rest. */
    fun isAwaited(key: String): Boolean = lock.withLock {
        tracks[key]?.let { track -> track.bypass || track.readers.any { it.waiting } } ?: false
    }

    /** How long something has been wanted from the server with nothing arriving. */
    fun silentForMs(): Long = lock.withLock {
        if (fetcher == null) 0 else nowMs() - maxOf(lastByteAt, busySince)
    }

    private fun nowMs(): Long = System.nanoTime() / 1_000_000

    /** True while the song being played still needs the link to itself. */
    fun needsLink(): Boolean = lock.withLock {
        val track = wanted.firstOrNull()?.let(tracks::get) ?: return false
        if (track.complete || track.bypass || track.refused != null) return false
        val reader = track.readers.lastOrNull() ?: return false
        track.held.endOfRunAt(reader.position) - reader.position < COMFORTABLE_LEAD_BYTES &&
            (track.total < 0 || track.held.endOfRunAt(reader.position) < track.total)
    }

    /**
     * A reader over [key] at [position], once its size is known. Null when the
     * song cannot be kept here and has to be played straight from the network.
     */
    fun open(key: String, uri: String, position: Long): Reader? {
        val reader = lock.withLock {
            val track = trackFor(key)
            track.uri = uri
            track.refused = null
            Reader(track, position).also { track.readers.add(it) }
        }
        try {
            lock.withLock {
                reader.awaitWhile { reader.track.total < 0 && !reader.track.bypass }
                if (!reader.track.bypass) {
                    reader.openFile()
                    return reader
                }
            }
        } catch (error: Throwable) {
            reader.close()
            throw error
        }
        reader.close()
        return null
    }

    inner class Reader internal constructor(
        internal val track: Track,
        position: Long,
    ) : Closeable {
        private var file: RandomAccessFile? = null
        internal var waiting = false
            private set
        var position = position
            private set
        val totalBytes: Long get() = track.total

        /** Bytes at [position], waiting for them if they are still on the way. -1 at the end. */
        fun read(buffer: ByteArray, offset: Int, length: Int): Int {
            if (length == 0) return 0
            val available = lock.withLock {
                if (position >= track.total) return -1
                awaitWhile { track.held.endOfRunAt(position) <= position }
                track.held.endOfRunAt(position) - position
            }
            val source = file ?: throw IOException("Reader is closed")
            source.seek(position)
            val read = source.read(buffer, offset, minOf(length.toLong(), available).toInt())
            if (read < 0) throw IOException("The stored song is shorter than expected")
            lock.withLock {
                position += read
                // Nothing running: the lead may have been used up enough to go on.
                if (fetcher == null) wake()
            }
            return read
        }

        override fun close() = lock.withLock {
            track.readers.remove(this)
            file?.close()
            file = null
            forgetUnused()
        }

        internal fun openFile() {
            file = RandomAccessFile(if (track.complete) track.finished else track.partial, "r")
        }

        /** Holding [lock]: waits until [missing] is false. */
        internal fun awaitWhile(missing: () -> Boolean) {
            if (!missing()) return
            waiting = true
            try {
                wake()
                while (missing()) {
                    track.refused?.let { throw it }
                    // Opened again, it is played straight from the network.
                    if (track.bypass) throw IOException("No room to keep the rest of the song")
                    changed.await()
                }
            } catch (_: InterruptedException) {
                Thread.currentThread().interrupt()
                throw InterruptedIOException()
            } finally {
                waiting = false
            }
        }
    }

    // ---------------- Fetching ----------------

    /** Holding [lock]: something to fetch may have changed. */
    private fun wake() {
        if (fetcher == null && nextJob() != null) {
            busySince = nowMs()
            fetcher = thread(name = "samo-track-fetch", isDaemon = true) { fetchLoop() }
        }
        // A read blocked on a slow socket for something nobody needs any more
        // would otherwise hold up what they do need.
        active?.let { if (!stillRight(it)) upstream.abort() }
        changed.signalAll()
    }

    private fun fetchLoop() {
        while (true) {
            val job = lock.withLock {
                val next = nextJob()
                if (next == null) {
                    fetcher = null
                    return
                }
                active = next
                activePosition = next.position
                retryNow = false
                next
            }
            val error = try {
                fetch(job)
                null
            } catch (error: IOException) {
                error
            } catch (error: Exception) {
                // Not the network: the same request would fail the same way, so
                // the song is refused rather than retried. Left to escape, it
                // ended this thread with `fetcher` still set (nothing fetched
                // again) or took the app down. The player reports the cause.
                RefusedException(IOException(error))
            }
            lock.withLock {
                val abandoned = !stillRight(job)
                active = null
                if (error is RefusedException) {
                    job.track.refused = error.cause as? IOException ?: error
                    changed.signalAll()
                } else if (error != null && !abandoned && !retryNow) {
                    val delay = retryDelaysMs[failures.coerceAtMost(retryDelaysMs.lastIndex)]
                    failures++
                    val failedAt = nowMs()
                    while (!retryNow && stillRight(job)) {
                        // Only somebody waiting to hear it is in a hurry.
                        val hurry = job.track.readers.any { it.waiting }
                        val left = failedAt + (if (hurry) delay else delay * 5) - nowMs()
                        if (left <= 0) break
                        changed.await(left, TimeUnit.MILLISECONDS)
                    }
                }
                forgetUnused()
            }
        }
    }

    private fun fetch(job: Job) {
        val track = job.track
        upstream.open(track.uri, job.position).use { body ->
            // Created before the size is announced: that is a reader's cue to open it.
            RandomAccessFile(track.partial, "rw").use { output ->
                if (!admit(track, body.totalBytes)) return
                output.seek(job.position)
                var position = job.position
                val buffer = ByteArray(CHUNK_BYTES)
                while (position < track.total) {
                    val read = body.read(buffer)
                    if (read < 0) throw IOException("Connection closed at $position of ${track.total}")
                    val length = minOf(read.toLong(), track.total - position).toInt()
                    output.write(buffer, 0, length)
                    val done = lock.withLock {
                        track.held.add(position, position + length)
                        position += length
                        activePosition = position
                        lastByteAt = nowMs()
                        failures = 0
                        changed.signalAll()
                        !stillRight(job)
                    }
                    if (done) break
                }
            }
        }
        finishIfWhole(track)
    }

    /** Learns the song's size from its first response, and whether it can be kept. */
    private fun admit(track: Track, total: Long): Boolean {
        val fits = total <= 0 || makeRoom(track, total)
        return lock.withLock {
            if (total <= 0 || !fits) {
                track.bypass = true
            } else if (track.total != total) {
                // First answer, or the file changed on the server since: what
                // was fetched belongs to a different file.
                track.held.clear()
                track.total = total
            }
            changed.signalAll()
            !track.bypass
        }
    }

    private fun finishIfWhole(track: Track) {
        lock.withLock {
            if (track.complete || track.total <= 0 || !track.held.covers(0, track.total)) return
            // Readers keep their open file through a rename.
            track.complete = track.partial.renameTo(track.finished)
        }
    }

    /** Holding [lock]: what to fetch now, most urgent first. */
    private fun nextJob(): Job? {
        // A reader waiting on a song that is not in the list yet is the player
        // opening something before it has said so: that is the most urgent.
        tracks.values.forEach { track ->
            if (track.key !in wanted) track.readers.forEach { r -> gapFor(track, r)?.let { return it } }
        }
        wanted.forEach { key ->
            val track = tracks[key] ?: return@forEach
            val reader = track.readers.firstOrNull { it.waiting } ?: track.readers.lastOrNull()
            gapFor(track, reader)?.let { return it }
        }
        return null
    }

    private fun gapFor(track: Track, reader: Reader?): Job? {
        if (track.complete || track.bypass || track.refused != null) return null
        val from = reader?.position ?: 0
        if (track.total < 0) return Job(track, from)
        if (track.key == wanted.firstOrNull() && reader?.waiting != true) {
            // Past the limit the connection is dropped, and picked up again once
            // the player has used up half the lead rather than at every read.
            val running = active?.track === track
            val limit = if (running) aheadLimit else aheadLimit / 2
            if (track.held.endOfRunAt(from) - from >= limit) return null
        }
        val gap = track.held.firstGap(from, track.total) ?: track.held.firstGap(0, track.total)
        return gap?.let { Job(track, it) }
    }

    /** Holding [lock]: the running fetch is (about to be) at what [nextJob] would pick. */
    private fun stillRight(job: Job): Boolean {
        val next = nextJob() ?: return false
        return next.track === job.track &&
            next.position >= activePosition &&
            next.position - activePosition <= SKIP_AHEAD_BYTES
    }

    // ---------------- Files ----------------

    private fun trackFor(key: String): Track = tracks.getOrPut(key) {
        Track(key, fileFor(key, PARTIAL), fileFor(key, FINISHED)).also { track ->
            val size = track.finished.length()
            if (size > 0) {
                track.finished.setLastModified(System.currentTimeMillis())
                track.total = size
                track.held.add(0, size)
                track.complete = true
            }
        }
    }

    /** Holding [lock]: drops what nobody reads or wants; its partial file goes too. */
    private fun forgetUnused() {
        tracks.values.removeAll { track ->
            val unused = track.readers.isEmpty() && track.key !in wanted && active?.track !== track
            if (unused && !track.complete) track.partial.delete()
            unused
        }
    }

    /** Deletes the songs played longest ago until [needed] more bytes fit. */
    private fun makeRoom(track: Track, needed: Long): Boolean {
        val keep = lock.withLock { tracks.values.flatMap { listOf(it.partial.name, it.finished.name) }.toSet() }
        val files = directory.listFiles().orEmpty().filter { it.name != track.partial.name }
        var used = files.sumOf { it.length() }
        val capacity = capacityBytes()
        for (file in files.filter { it.name !in keep }.sortedBy { it.lastModified() }) {
            if (used + needed <= capacity) break
            used -= file.length()
            file.delete()
        }
        return used + needed <= capacity
    }

    private fun fileFor(key: String, suffix: String): File {
        val digest = MessageDigest.getInstance("SHA-1").digest(key.toByteArray())
        return File(directory, digest.joinToString("") { "%02x".format(it) } + suffix)
    }

    private companion object {
        const val PARTIAL = ".part"
        const val FINISHED = ".song"
        const val CHUNK_BYTES = 64 * 1024

        /** Cheaper to read through than to open a new connection past. */
        const val SKIP_AHEAD_BYTES = 512L * 1024

        /** With this much fetched past the player, other transfers may run. */
        const val COMFORTABLE_LEAD_BYTES = 2L * 1024 * 1024
    }
}

/** Which bytes of a file are present: sorted, merged, end-exclusive. */
internal class ByteRanges {
    private class Run(var start: Long, var end: Long)

    private val runs = ArrayList<Run>()

    fun clear() = runs.clear()

    fun add(start: Long, end: Long) {
        if (end <= start) return
        val merged = Run(start, end)
        val iterator = runs.iterator()
        var index = 0
        while (iterator.hasNext()) {
            val run = iterator.next()
            if (run.end < start) {
                index++
            } else if (run.start <= end) {
                merged.start = minOf(merged.start, run.start)
                merged.end = maxOf(merged.end, run.end)
                iterator.remove()
            }
        }
        runs.add(index, merged)
    }

    /** Where the run containing [position] ends; [position] itself when it is missing. */
    fun endOfRunAt(position: Long): Long =
        runs.firstOrNull { position >= it.start && position < it.end }?.end ?: position

    /** The first missing byte in [from, total), or null when there is none. */
    fun firstGap(from: Long, total: Long): Long? = endOfRunAt(from).takeIf { it < total }

    fun covers(start: Long, end: Long): Boolean = endOfRunAt(start) >= end
}
