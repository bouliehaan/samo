package app.samo.android.audio

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import app.samo.android.audio.SamoDownloads.Outcome
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Request
import okhttp3.Response
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

/**
 * Works through the download queue ([SamoDownloads]) until it is empty, a few
 * songs at a time.
 *
 * The system may stop a job after ten minutes, or the moment the network goes.
 * Neither is a failure: every transfer keeps its `.part` file and goes on from
 * there when WorkManager runs this again.
 */
internal class SamoDownloadWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    /** Tries in a row that did not reach the server at all. */
    private val unreachable = AtomicInteger(0)

    override suspend fun doWork(): Result {
        // Left over from versions that made one job per song. The rows are in
        // the registry and go with the queue.
        if (inputData.getString(LEGACY_ENTRY_ID) != null) return Result.success()
        if (!SamoDownloads.startQueue(applicationContext)) return Result.success()
        var finished = false
        try {
            SamoDownloadService.begin(applicationContext)
            coroutineScope {
                repeat(CONCURRENT_TRANSFERS) { launch(Dispatchers.IO) { workThroughQueue() } }
            }
            finished = unreachable.get() < GIVE_UP_AFTER
        } finally {
            SamoDownloadService.finish()
            // The Wi-Fi job comes back only with Wi-Fi. Something the user asked
            // for must not wait for that, so it never counts as on its way.
            val wifiOnly = inputData.getBoolean(WIFI_ONLY, false)
            SamoDownloads.endQueue(applicationContext, willRestart = !finished && !wifiOnly)
        }
        return if (finished) Result.success() else Result.retry()
    }

    private suspend fun CoroutineScope.workThroughQueue() {
        while (isActive && unreachable.get() < GIVE_UP_AFTER) {
            when (val next = SamoDownloads.nextTransfer(applicationContext)) {
                is SamoDownloads.Next.Nothing -> return
                is SamoDownloads.Next.Wait ->
                    withTimeoutOrNull(next.ms.coerceIn(100, 10_000)) { SamoDownloads.wake.receive() }
                is SamoDownloads.Next.Transfer -> {
                    // There may be more; have the next idle one look.
                    SamoDownloads.wake.trySend(Unit)
                    val outcome = try {
                        transfer(next.entry)
                    } catch (error: Exception) {
                        // Not a network error: those are dealt with where they
                        // happen. No room on the device is the usual one.
                        Log.w(TAG, "download failed id=${next.entry.id}", error)
                        Outcome.Stumbled(error.message ?: "Download failed")
                    }
                    SamoDownloads.finishTransfer(applicationContext, next.entry.id, outcome)
                    val misses = unreachable.get()
                    if (misses > 0) {
                        SamoServerAddress.recheck(applicationContext)
                        delay(UNREACHABLE_DELAY_MS * misses)
                    }
                }
            }
        }
    }

    private fun CoroutineScope.transfer(entry: SamoDownloads.Entry): Outcome {
        val destination = SamoDownloads.localFileForEntry(applicationContext, entry)
        val partial = SamoDownloads.partialFileForEntry(applicationContext, entry)

        // The phone may have it already: in another playlist, or because it was
        // just played.
        SamoDownloads.sharedCopy(applicationContext, entry)?.let { twin ->
            partial.delete()
            return Outcome.Done(twin.localUri!!, twin.totalBytes ?: 0)
        }
        SamoTracks.keyFor(entry)
            ?.let { SamoTracks.store(applicationContext).completeFile(it.toString()) }
            ?.let { played ->
                // Null when it was cleared away just now.
                runCatching { played.copyTo(partial, overwrite = true) }.getOrNull()
            }
            ?.let { return publish(partial, destination) }

        // Sent with the session the device holds now, never the token the song
        // was queued with: signing out revoked that one.
        val session = SamoSessionCredentials.resolve(applicationContext, entry.credentialClaim)
            as? SamoSessionCredentials.Resolution.Usable
            ?: return Outcome.NoSession(rejectedCredential = null)

        var written = if (partial.exists()) partial.length() else 0L
        if (written > 0 && written == entry.totalBytes) return publish(partial, destination)

        var forceFreshToken = false
        var restarted = written == 0L
        while (true) {
            val response = try {
                open(entry, session, written, forceFreshToken)
                    ?: return Outcome.NoSession(session.credential)
            } catch (error: IOException) {
                Log.i(TAG, "server not reached: ${error.message}")
                unreachable.incrementAndGet()
                return Outcome.Interrupted(written, entry.totalBytes)
            }
            response.use {
                unreachable.set(0)
                val decision = SamoDownloadResume.decide(
                    responseCode = response.code,
                    resumeFrom = written,
                    contentLength = response.body?.contentLength() ?: -1,
                    contentRangeTotal = SamoDownloadResume.parseContentRangeTotal(
                        response.header("Content-Range"),
                    ),
                    knownTotal = entry.totalBytes,
                    canRefreshToken = !forceFreshToken,
                    canRestart = !restarted,
                )
                when (decision) {
                    is SamoDownloadResume.Decision.RefreshToken -> forceFreshToken = true
                    is SamoDownloadResume.Decision.RestartFromZero -> {
                        partial.delete()
                        written = 0
                        restarted = true
                    }
                    is SamoDownloadResume.Decision.Terminal ->
                        return Outcome.Failed(decision.message, decision.recoverable)
                    is SamoDownloadResume.Decision.Transient ->
                        return Outcome.Stumbled(decision.message)
                    is SamoDownloadResume.Decision.Proceed ->
                        return receive(entry, response, partial, destination, decision)
                }
            }
        }
    }

    private fun CoroutineScope.receive(
        entry: SamoDownloads.Entry,
        response: Response,
        partial: File,
        destination: File,
        from: SamoDownloadResume.Decision.Proceed,
    ): Outcome {
        val total = from.totalBytes.takeIf { it > 0 }
        var written = from.resumeFrom
        val room = partial.absoluteFile.parentFile!!.usableSpace - LEAVE_FREE_BYTES
        if (room < (total ?: 0) - written) {
            return Outcome.Failed("Not enough room on this phone", recoverable = true)
        }
        var reportedAt = 0L
        val input = response.body!!.byteStream()
        // Appends to what an earlier try left, or starts over when the server
        // is sending the file from the beginning.
        FileOutputStream(partial, written > 0).use { output ->
            val buffer = ByteArray(64 * 1024)
            while (true) {
                if (SamoDownloads.isRetired(entry.id)) {
                    partial.delete()
                    return Outcome.Retired
                }
                if (!isActive) return Outcome.Interrupted(written, total)
                val read = try {
                    input.read(buffer)
                } catch (error: IOException) {
                    Log.i(TAG, "link dropped at $written of $total: ${error.message}")
                    return cutShort(written, total, gained = written > from.resumeFrom)
                }
                if (read < 0) break
                output.write(buffer, 0, read)
                written += read

                val now = SystemClock.elapsedRealtime()
                if (now - reportedAt >= PROGRESS_REPORT_INTERVAL_MS) {
                    reportedAt = now
                    SamoDownloads.reportProgress(applicationContext, entry.id, written, total)
                }
                giveWayToPlayer()
            }
            // On the disk before it takes its name: a phone that loses power
            // first can keep a finished file's name and lose what was in it.
            output.fd.sync()
        }
        if (total != null && written < total) {
            // Ended early, without an error. Renaming this into place would pass
            // half a song off as a whole one.
            return cutShort(written, total, gained = written > from.resumeFrom)
        }
        return publish(partial, destination)
    }

    /** An answer that brought nothing counts against the song. One bad file
     *  would otherwise be asked for again without end. */
    private fun cutShort(written: Long, total: Long?, gained: Boolean): Outcome {
        if (!gained) return Outcome.Stumbled("The server sent no data")
        unreachable.incrementAndGet()
        return Outcome.Interrupted(written, total)
    }

    /** What is playing needs the link more. Bounded, so the server does not
     *  take a paused transfer for a dead one. */
    private fun CoroutineScope.giveWayToPlayer() {
        val until = SystemClock.elapsedRealtime() + MAX_PAUSE_MS
        while (
            isActive && SystemClock.elapsedRealtime() < until &&
            SamoDownloads.linkIsNeeded(applicationContext)
        ) {
            Thread.sleep(100)
        }
    }

    private fun publish(partial: File, destination: File): Outcome {
        val bytes = partial.length()
        if (!partial.renameTo(destination)) {
            throw IOException("Could not move the download into place")
        }
        return Outcome.Done(Uri.fromFile(destination).toString(), bytes)
    }

    /** Null when the server refuses the session. */
    private fun open(
        entry: SamoDownloads.Entry,
        session: SamoSessionCredentials.Resolution.Usable,
        from: Long,
        forceFreshToken: Boolean,
    ): Response? {
        // A queued download outlives the network it was queued on, so its URL
        // follows the session to wherever the server is reached now.
        val url = SamoNativeStreamUrl.rehomeUrl(entry.sourceUrl, session.serverUrl) ?: entry.sourceUrl
        val tokenProblem = SamoNativeStreamUrl.ensureFreshTokenBlocking(
            session.serverUrl,
            session.credential,
            forceFreshToken,
        )
        if (tokenProblem == SamoNativeStreamUrl.MintFailureReason.Auth) return null
        val request = Request.Builder().url(
            SamoNativeStreamUrl.freshenUrlTokenFromCache(url, session.serverUrl, session.credential) ?: url,
        )
        if (from > 0) request.header("Range", "bytes=$from-")
        return SamoHttp.stream.newCall(request.build()).execute()
    }

    companion object {
        const val WIFI_ONLY = "wifiOnly"
        private const val TAG = "SamoDownloadWorker"
        private const val LEGACY_ENTRY_ID = "entryId"
        /** A phone with no room at all stops working. */
        private const val LEAVE_FREE_BYTES = 500L * 1024 * 1024
        private const val CONCURRENT_TRANSFERS = 3
        private const val PROGRESS_REPORT_INTERVAL_MS = 250L
        private const val MAX_PAUSE_MS = 20_000L

        /** After this many misses WorkManager's own, longer, backoff takes over. */
        private const val GIVE_UP_AFTER = 6
        private const val UNREACHABLE_DELAY_MS = 2_000L
    }
}
