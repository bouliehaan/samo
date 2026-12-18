package app.samo.android.audio

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import com.facebook.react.bridge.ReadableMap
import java.io.File
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * How often a playing item's position is written between its start, pause and
 * end writes. A book or an episode resumes from it, so often. Nothing resumes a
 * song mid-way, and a write every 20 s kept the phone's radio awake for as long
 * as music played; one every 10 minutes is still well inside the hour after
 * which the server forgets a play, so a long mix still counts as listened to.
 */
internal fun progressWriteIntervalMs(kind: String): Long =
    if (kind == "music-track") 10 * 60_000L else 20_000L

/**
 * Native playback progress writer. Replaces the JS-side `samo-playback-sync.ts`
 * + `abs-progress.ts` 20s interval. Runs on the playback foreground service's
 * main looper, so it keeps polling and writing while the JS runtime is
 * Doze-frozen — which is when "I closed the app and it forgot my spot" used to
 * happen.
 *
 * Lifecycle from [SamoAudioEngine]:
 *  - [attach] when a new MediaItem starts loading. Carries source-id parsing
 *    JS already did, so this side never has to learn the playback-id grammar.
 *  - [setPlaying] from the Player.Listener when isPlaying flips. Starts/stops
 *    the polling Runnable.
 *  - [flushNow] on pause / seek / explicit user action.
 *  - [detach] when the item ends (natural end OR replaced by a new attach).
 *    Completed=true flips touchLastPositionAt+incrementPlayCount on the final
 *    write (and `completed: true` on audiobook/podcast, mirroring abs-progress).
 *
 * Durability ([SamoProgressJournal], bound via [bindPersistence]):
 *  - every write is journaled before its network attempt and replayed on next
 *    launch if a hard kill lands before the ack;
 *  - the latest position per item is retained as a RESUME CACHE, so on a flaky
 *    LAN a failed live resume read falls back to the local value instead of
 *    restarting the book at 0 (see [getResumeSeconds]).
 */
internal object SamoProgressSync {
    private const val TAG = "SamoProgressSync"
    private const val POLL_INTERVAL_MS = 1_000L
    /** Bounded retry for transient network failures on a write (esp. the final
     *  pause/end write, whose loss is what "forgot my spot" feels like). The
     *  backoff is SCHEDULED, never slept, so it can't back up the write queue. */
    private const val MAX_WRITE_RETRIES = 3
    private const val RETRY_BACKOFF_MS = 1_500L

    private val mainHandler = Handler(Looper.getMainLooper())

    /** The journal's own thread: quick file work only, so a resume read never
     *  waits behind a PATCH that is waiting on a slow server. */
    private val journalExecutor = Executors.newSingleThreadExecutor()

    /** The PATCHes, which can each take seconds, and their retries. */
    private val sendExecutor: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor()

    @Volatile private var appContext: Context? = null

    private data class TrackContext(
        val kind: String,
        val targetId: String,
        /** Whose progress this is. Resolved to an address and a token when a
         *  write is sent, not when the track started: the server may have
         *  moved to its other address since, or the user signed in again. */
        val claim: SamoSessionCredentials.Claim,
        val playlistId: String?,
        /** Per-book progress offset for multi-file audiobooks; 0 otherwise. */
        val progressOffsetSeconds: Long,
    )

    private data class ActiveItem(
        val sessionId: String,
        val context: TrackContext,
        var lastWriteMs: Long = 0L,
        var lastPositionMs: Long = 0L,
        var lastDurationMs: Long = -1L,
        var startedWritten: Boolean = false,
    )

    private var active: ActiveItem? = null
    private var positionSupplier: (() -> Long?)? = null
    private var durationSupplier: (() -> Long?)? = null
    private var isPlaying = false
    private var stallCheckCount = 0
    var onPlaybackStalled: (() -> Unit)? = null

    /** Durable last-position-per-item store; null until [bindPersistence]. */
    private var journal: SamoProgressJournal? = null

    private val pollRunnable = object : Runnable {
        override fun run() {
            val item = active
            val supplier = positionSupplier
            val durationFn = durationSupplier
            if (item != null && isPlaying && supplier != null) {
                val positionMs = supplier() ?: item.lastPositionMs
                val durationMs = durationFn?.invoke() ?: item.lastDurationMs

                if (positionMs == item.lastPositionMs && positionMs != item.lastDurationMs) {
                    stallCheckCount++
                    if (stallCheckCount >= 3) {
                        Log.w(TAG, "Hardware offload watchdog tripped: playhead stalled at ${positionMs}ms")
                        onPlaybackStalled?.invoke()
                        stallCheckCount = 0
                    }
                } else {
                    stallCheckCount = 0
                }

                item.lastPositionMs = positionMs
                if (durationMs > 0) {
                    item.lastDurationMs = durationMs
                }
                maybeWriteThrottled(item, positionMs, durationMs)
            }
            if (isPlaying) {
                mainHandler.postDelayed(this, POLL_INTERVAL_MS)
            }
        }
    }

    /**
     * Bind position + duration suppliers once (engine binds when the
     * PlaybackService comes up). Caller is responsible for null-guarding if
     * the service is later unbound.
     */
    fun bindPlayerSuppliers(position: () -> Long?, duration: () -> Long?) {
        positionSupplier = position
        durationSupplier = duration
    }

    /**
     * Point the durable journal at the app's private files dir and immediately
     * replay anything a previous process left unsent — i.e. a write that was
     * journaled but whose ack never arrived before a hard kill. Called once at
     * engine construction; the work is enqueued on [journalExecutor] so it
     * serializes with (and precedes) live writes.
     */
    fun bindPersistence(context: Context) {
        val app = context.applicationContext
        if (appContext == null) {
            // A write held back because the server could not be reached goes
            // out as soon as it answers again, not at the next app start.
            SamoServerAddress.addListener { answered -> if (answered) replayPendingWrites(null) }
        }
        appContext = app
        journalExecutor.execute {
            if (journal == null) {
                journal = SamoProgressJournal(File(app.filesDir, "samo_progress_pending.json"))
            }
            replayPending()
        }
    }

    fun attach(item: ReadableMap, sessionId: String, startPositionMs: Long) {
        mainHandler.post { attachLocked(item, sessionId, startPositionMs) }
    }

    private fun attachLocked(item: ReadableMap, sessionId: String, startPositionMs: Long) {
        // Detach previous (writes a final state for the outgoing track) before
        // adopting the new context. Doing this in-line on the main looper keeps
        // the write order deterministic.
        active?.let { previous ->
            // Use the OUTGOING item's tracked position, NEVER a live read: by now
            // the player may already hold the incoming item, so positionSupplier
            // would return its (≈0) position and clobber the real one with 0.
            writeForActive(
                previous,
                previous.lastPositionMs,
                previous.lastDurationMs,
                force = true,
                touchLastPlayed = false,
                completed = false,
                incrementPlayCount = false,
                reason = "switch",
            )
        }

        val context = buildContext(item)
        if (context == null) {
            active = null
            stopPolling()
            return
        }

        active = ActiveItem(
            sessionId = sessionId,
            context = context,
            lastPositionMs = startPositionMs.coerceAtLeast(0L),
        )

        // Started write — same as JS syncSamoMusicPlaybackStarted /
        // syncAbsProgressImmediate(touchLastPlayedAt). Fires immediately so the
        // server sees "user is listening" without waiting for the first 20s
        // throttle window to elapse.
        writeForActive(
            active!!,
            startPositionMs,
            durationMs = -1L,
            force = true,
            touchLastPlayed = true,
            completed = false,
            incrementPlayCount = false,
            reason = "started",
        )
        active!!.startedWritten = true

        // Per-playlist scrobble started — fires once per playlist session.
        context.playlistId?.let { playlistId ->
            if (context.kind == "music-track") {
                writeRaw(
                    context.claim,
                    "music-playlist",
                    playlistId,
                    SamoServerClient.PlaybackPatch(touchLastPlayedAt = true),
                    reason = "playlist-started",
                )
            }
        }

        if (isPlaying) {
            startPolling()
        }
    }

    fun setPlaying(playing: Boolean) {
        mainHandler.post {
            if (isPlaying == playing) return@post
            isPlaying = playing
            stallCheckCount = 0
            if (playing) {
                startPolling()
            } else {
                stopPolling()
                val item = active
                if (item != null) {
                    // Live read is correct here (the active item is still current);
                    // record it so a later detach/switch has the fresh position.
                    val positionMs = positionSupplier?.invoke() ?: item.lastPositionMs
                    item.lastPositionMs = positionMs
                    val durationMs = durationSupplier?.invoke() ?: item.lastDurationMs
                    if (durationMs > 0) item.lastDurationMs = durationMs
                    writeForActive(
                        item,
                        positionMs,
                        durationMs,
                        force = true,
                        touchLastPlayed = false,
                        completed = false,
                        incrementPlayCount = false,
                        reason = "pause",
                    )
                }
            }
        }
    }

    fun flushNow(reason: String) {
        mainHandler.post {
            val item = active ?: return@post
            // Live read is correct here (seek of the active item); record it so a
            // later detach/switch has the fresh position.
            val positionMs = positionSupplier?.invoke() ?: item.lastPositionMs
            item.lastPositionMs = positionMs
            val durationMs = durationSupplier?.invoke() ?: item.lastDurationMs
            if (durationMs > 0) item.lastDurationMs = durationMs
            writeForActive(
                item,
                positionMs,
                durationMs,
                force = true,
                touchLastPlayed = false,
                completed = false,
                incrementPlayCount = false,
                reason = reason,
            )
        }
    }

    /**
     * Item ended (natural end OR explicit stop). [completed] should be true
     * for natural end of track — fires the "submission" write that increments
     * play count (music) or marks completed (audiobook/podcast).
     */
    fun detach(completed: Boolean, reason: String) {
        mainHandler.post {
            val item = active ?: return@post
            // Use the OUTGOING item's tracked position, NOT a live read: by the
            // time detach runs the player may already have loaded the next item
            // (e.g. switching to radio), so positionSupplier returns its ≈0
            // position and would clobber the real one. lastPositionMs is kept
            // fresh by the poll loop + pause/seek writes.
            val positionMs = item.lastPositionMs
            val durationMs = item.lastDurationMs
            writeForActive(
                item,
                positionMs,
                durationMs,
                force = true,
                touchLastPlayed = completed,
                completed = completed,
                incrementPlayCount = completed && item.context.kind == "music-track",
                reason = reason,
            )
            // Per-playlist scrobble submission — fires once on natural end of
            // a music-track playing in a playlist context.
            if (completed && item.context.kind == "music-track") {
                item.context.playlistId?.let { playlistId ->
                    writeRaw(
                        item.context.claim,
                        "music-playlist",
                        playlistId,
                        SamoServerClient.PlaybackPatch(
                            touchLastPlayedAt = true,
                            incrementPlayCount = true,
                        ),
                        reason = "playlist-submitted",
                    )
                }
            }
            active = null
            stopPolling()
        }
    }

    private fun buildContext(item: ReadableMap): TrackContext? {
        val kind = item.getOptionalString("samoProgressKind")
        val targetId = item.getOptionalString("samoProgressTargetId")
        val claim = item.samoCredentialClaim()
        if (kind.isNullOrBlank() || targetId.isNullOrBlank() ||
            (claim.connectionKey.isNullOrBlank() && claim.serverUrl.isNullOrBlank())
        ) {
            return null
        }
        val offsetSeconds =
            item.getOptionalDouble("progressOffsetSeconds")?.toLong() ?: 0L
        return TrackContext(
            kind = kind,
            targetId = targetId,
            claim = claim,
            playlistId = item.getOptionalString("samoPlaylistId"),
            progressOffsetSeconds = offsetSeconds.coerceAtLeast(0L),
        )
    }

    private fun maybeWriteThrottled(item: ActiveItem, positionMs: Long, durationMs: Long) {
        val now = SystemClock.uptimeMillis()
        if (now - item.lastWriteMs < progressWriteIntervalMs(item.context.kind)) {
            return
        }
        writeForActive(
            item,
            positionMs,
            durationMs,
            force = false,
            touchLastPlayed = false,
            completed = false,
            incrementPlayCount = false,
            reason = "poll",
        )
    }

    private fun writeForActive(
        item: ActiveItem,
        positionMs: Long,
        durationMs: Long,
        force: Boolean,
        touchLastPlayed: Boolean,
        completed: Boolean,
        incrementPlayCount: Boolean,
        reason: String,
    ) {
        val context = item.context
        val nativePositionSeconds = positionMs.coerceAtLeast(0L) / 1000L
        val bookPositionSeconds = nativePositionSeconds + context.progressOffsetSeconds

        // `completed` is asserted EXPLICITLY: true only on natural end of the book
        // (detach completed=true). Every other write (started/poll/pause/switch)
        // sends false. This both (a) avoids the old ratio that divided the
        // BOOK position by the current FILE's duration — which tripped >=96%
        // the instant a multi-file book advanced past its first file, wrongly
        // marking the whole book finished — and (b) self-heals any book already
        // corrupted to completed=true, because the first write on the next
        // listen now clears it. Music tracks never carry a completed flag.
        val completedFlag: Boolean? = if (context.kind == "music-track") null else completed

        val patch = SamoServerClient.PlaybackPatch(
            progressSeconds = bookPositionSeconds,
            completed = completedFlag,
            touchLastPlayedAt = touchLastPlayed,
            touchLastPositionAt = true,
            incrementPlayCount = incrementPlayCount,
        )

        item.lastWriteMs = SystemClock.uptimeMillis()

        writeRaw(
            context.claim,
            context.kind,
            context.targetId,
            patch,
            reason = reason,
        )
    }

    private fun writeRaw(
        claim: SamoSessionCredentials.Claim,
        kind: String,
        targetId: String,
        patch: SamoServerClient.PlaybackPatch,
        reason: String,
    ) {
        val entry = SamoProgressJournal.PendingWrite(
            connectionKey = claim.connectionKey,
            serverUrl = claim.serverUrl.orEmpty(),
            bearer = claim.credential.orEmpty(),
            kind = kind,
            targetId = targetId,
            progressSeconds = patch.progressSeconds ?: 0L,
            completed = patch.completed,
            touchLastPlayedAt = patch.touchLastPlayedAt,
            touchLastPositionAt = patch.touchLastPositionAt,
            incrementPlayCount = patch.incrementPlayCount,
            updatedAtMs = System.currentTimeMillis(),
        )
        journalExecutor.execute {
            // Journal BEFORE the attempt: a process-kill mid-write leaves the
            // position on disk for next-launch replay. The entry is KEPT after
            // the ack (flagged sent) so it doubles as the resume cache.
            journal?.upsert(entry)
            sendExecutor.execute {
                attemptOnce(entry, claim, patch, reason, attempt = 0, replay = false, sessions = null)
            }
        }
    }

    /** [block] on the journal's thread, from the send thread. Quick: the journal
     *  thread never waits on the network. */
    private fun <T> journalRead(block: (SamoProgressJournal) -> T?): T? =
        journalExecutor.submit(Callable { journal?.let(block) }).get()

    private fun markSent(entry: SamoProgressJournal.PendingWrite) {
        journalExecutor.execute { journal?.markSent(entry.kind, entry.targetId, entry.updatedAtMs) }
    }

    /**
     * One PATCH attempt, run on [sendExecutor], to the address and with the
     * token the device holds for the item's server NOW: the server may have
     * moved to its other address since the track started, or the user signed
     * in again. On a network failure it RE-SCHEDULES itself with a growing
     * backoff rather than sleeping the thread. A retry or a replay first checks
     * that no newer write for the same item has been journaled since (a stale
     * one must not overwrite a newer position). On success, or when the server
     * refuses the write for good, the journal entry is flagged sent (kept as
     * the resume value); otherwise it stays unsent for replay: when the server
     * answers again, at sign-in, or at the next start.
     */
    private fun attemptOnce(
        entry: SamoProgressJournal.PendingWrite,
        claim: SamoSessionCredentials.Claim,
        patch: SamoServerClient.PlaybackPatch,
        reason: String,
        attempt: Int,
        replay: Boolean,
        sessions: SamoAuthMirror.Sessions?,
    ) {
        val kind = entry.kind
        val targetId = entry.targetId
        if (attempt > 0 || replay) {
            val current = journalRead { it.resumeFor(kind, targetId) }
            if (current == null || current.updatedAtMs != entry.updatedAtMs || !current.unsent) {
                // A newer write owns this item now, or this one already went.
                return
            }
        }
        val app = appContext ?: return
        val resolution = if (sessions != null) {
            SamoSessionCredentials.resolve(claim, sessions)
        } else {
            SamoSessionCredentials.resolve(app, claim)
        }
        val session = resolution as? SamoSessionCredentials.Resolution.Usable
        if (session == null) {
            Log.i(TAG, "$kind/$targetId: signed out of its server; kept for the next sign-in")
            return
        }
        if (replay && attempt == 0) {
            // Sent late: the server may have heard of a later position since,
            // from another device, or this very write may have landed before
            // the process died.
            val serverAtMs = SamoServerClient.playbackPositionAtMs(
                session.serverUrl, session.credential, kind, targetId,
            )
            if (serverAtMs != null && serverAtMs >= entry.updatedAtMs) {
                markSent(entry)
                return
            }
        }
        val result = SamoServerClient.patchPlayback(session.serverUrl, session.credential, kind, targetId, patch)
        if (result is SamoServerClient.PatchResult.Success) {
            markSent(entry)
            Log.d(
                TAG,
                "PATCH /api/v1/playback/$kind/$targetId ok reason=$reason " +
                    "progressSeconds=${patch.progressSeconds}" +
                    if (attempt > 0) " (after $attempt retr${if (attempt == 1) "y" else "ies"})" else "",
            )
            return
        }
        val failure = (result as SamoServerClient.PatchResult.Failed).reason
        if (failure == SamoServerClient.PatchFailure.Rejected) {
            // Sending it again would be refused again, at every start.
            markSent(entry)
            return
        }
        if (failure == SamoServerClient.PatchFailure.Network && attempt < MAX_WRITE_RETRIES) {
            sendExecutor.schedule(
                { attemptOnce(entry, claim, patch, reason, attempt + 1, replay, sessions) },
                RETRY_BACKOFF_MS * (attempt + 1),
                TimeUnit.MILLISECONDS,
            )
            return
        }
        Log.w(
            TAG,
            "PATCH /api/v1/playback/$kind/$targetId failed " +
                "($failure) reason=$reason attempts=${attempt + 1} (kept for replay)",
        )
    }

    /**
     * Writes the journal still holds get another attempt now. [sessions] are
     * the device's sessions when they just changed
     * ([SamoSessionCredentials.onSessionsChanged]): signing in again after a
     * disconnect is exactly when the old token died. Null reads them.
     */
    fun replayPendingWrites(sessions: SamoAuthMirror.Sessions?) {
        journalExecutor.execute { replayPending(sessions) }
    }

    /**
     * Replay journaled writes left unsent: by a previous process (run via
     * [bindPersistence] before any live write), by a server that could not be
     * reached, or by a session that had expired. Each goes out with the time
     * it was taken rather than "now", and only if the server has not heard of
     * a later position since. Play-count increments are NEVER replayed:
     * patchPlayback isn't idempotent for them and the crashed write may
     * already have been applied server-side. Position and completed ARE
     * idempotent (last-writer-wins), so replaying them is safe.
     */
    private fun replayPending(sessions: SamoAuthMirror.Sessions? = null) {
        val j = journal ?: return
        val pendings = j.pending()
        if (pendings.isEmpty()) return
        Log.i(TAG, "Replaying ${pendings.size} pending progress write(s)")
        for (p in pendings) {
            val claim = SamoSessionCredentials.Claim(
                connectionKey = p.connectionKey,
                serverUrl = p.serverUrl.ifBlank { null },
                credential = p.bearer.ifBlank { null },
            )
            val patch = SamoServerClient.PlaybackPatch(
                progressSeconds = p.progressSeconds,
                completed = p.completed,
                lastPositionAtMs = p.updatedAtMs.takeIf { p.touchLastPositionAt },
                lastPlayedAtMs = p.updatedAtMs.takeIf { p.touchLastPlayedAt },
            )
            sendExecutor.execute {
                attemptOnce(p, claim, patch, "replay", attempt = 0, replay = true, sessions = sessions)
            }
        }
    }

    /**
     * Resume fallback for a flaky LAN: hands back the latest LOCALLY-known book
     * position for an item so JS can resume there when the live server read
     * fails, instead of restarting the book at 0 (and then overwriting the good
     * server position). Reads the journal on [journalExecutor] (its only safe
     * thread); [callback] gets null seconds when nothing is cached.
     */
    fun getResumeSeconds(kind: String, targetId: String, callback: (Long?, Boolean) -> Unit) =
        getResumeEntry(kind, targetId) { entry -> callback(entry?.progressSeconds, entry?.completed == true) }

    /**
     * The whole journal entry behind [getResumeSeconds], stamp included, so JS
     * can tell a position the phone saved after the server's last one from an
     * older one. [callback] gets null when nothing is cached.
     */
    fun getResumeEntry(kind: String, targetId: String, callback: (SamoProgressJournal.PendingWrite?) -> Unit) {
        journalExecutor.execute {
            val entry = journal?.resumeFor(kind, targetId)
            Log.d(
                TAG,
                "resume cache read $kind/$targetId -> " +
                    (entry?.let {
                        "${it.progressSeconds}s completed=${it.completed == true} " +
                            "at=${it.updatedAtMs} unsent=${it.unsent}"
                    } ?: "none"),
            )
            callback(entry)
        }
    }

    private fun startPolling() {
        mainHandler.removeCallbacks(pollRunnable)
        mainHandler.postDelayed(pollRunnable, POLL_INTERVAL_MS)
    }

    private fun stopPolling() {
        mainHandler.removeCallbacks(pollRunnable)
    }
}
