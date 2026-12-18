package app.samo.android.audio

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.SystemClock
import android.util.Log
import android.widget.Toast
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer

/**
 * Keeps something playing when what should be playing cannot.
 *
 * Songs and podcast episodes do not fail when the link does: [SamoTrackStore]
 * waits, and they go on by themselves. What is decided here is how long that
 * wait may last before the music moves on to the next song in the queue that is
 * already on the phone ([onPlayerState]).
 *
 * Everything else, radio and books, is read straight from the network, and for
 * those this recovers from ExoPlayer's errors:
 *
 *  - **Auth (401/403)** — the stream token expired mid-track. Mint a new one
 *    via [SamoNativeStreamUrl], rewrite the URL, re-prepare from the saved
 *    position. ONE auth-retry per source — if mint still fails after that,
 *    the bearer is genuinely dead and we surface as [Mode.StaleAuth].
 *
 *  - **Network with the network up** — transient blip (Wi-Fi handoff, brief
 *    interference). Quick exponential retry up to a small budget; the player
 *    usually wins on retry #1 once the radio stabilizes.
 *
 *  - **Network with the network DOWN** — dead spot. Don't burn any retries.
 *    Park as [Mode.WaitingForNetwork] until the phone is on a network again,
 *    looking every so often in case the server was what went away. Resume from
 *    the saved position.
 *
 *  - **Container / parse errors** — the response was not what we expected.
 *    Try the HLS-relabel rescue once; if that also fails, bubble to the user.
 *    Retrying a malformed body doesn't fix anything.
 *
 * A song the server refuses, or one that will not decode, is passed over.
 *
 * The recovery layer owns no state visible to JS. It decides what to do and
 * calls back into the [Host] to apply the decision. The engine is what JS
 * sees.
 */
internal class SamoPlaybackRecovery(
    private val context: Context,
    private val mainHandler: Handler,
    private val host: Host,
) {
    enum class Mode {
        /** Normal playback; the player owns the visible state. */
        Normal,

        /** A retry is scheduled or in flight (auth refresh, fast network retry,
         *  HLS relabel). The engine should show "buffering" to JS. */
        Recovering,

        /** Network is gone; parked until it comes back. */
        WaitingForNetwork,

        /** Bearer token was rejected by the server; cannot recover natively. */
        StaleAuth,

        /** Unrecoverable error. Bubble to JS. */
        Error,
    }

    interface Host {
        var currentMediaItem: MediaItem?
        var currentHlsFallbackAttempted: Boolean
        val currentSource: SamoAudioSourceSnapshot?
        var lastKnownPlaybackPositionMs: Long

        /** Which media item [lastKnownPlaybackPositionMs] belongs to. A saved
         *  position is only meaningful for the item it was observed on —
         *  honoring it across items is how one track's playhead leaked into
         *  another's recovery resume. */
        var lastKnownPlaybackMediaId: String?

        /** Which session the current item's stream belongs to. Resolved when
         *  a fresh stream token is minted, never used as the bearer itself —
         *  see [SamoSessionCredentials]. */
        val currentCredentialClaim: SamoSessionCredentials.Claim?

        /** Apply a recovery mode transition to the engine. The engine routes
         *  this through its own state machine and pushes the right status
         *  string to JS. */
        fun applyRecoveryMode(mode: Mode)
    }

    private val hlsFallbackErrorCodes = setOf(
        PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
        PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
        PlaybackException.ERROR_CODE_PARSING_MANIFEST_UNSUPPORTED,
        PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED,
        PlaybackException.ERROR_CODE_IO_INVALID_HTTP_CONTENT_TYPE,
    )

    private val networkClassErrorCodes = setOf(
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
        PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
        PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
        PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW,
        PlaybackException.ERROR_CODE_REMOTE_ERROR,
    )

    private val maxFastReconnectAttempts = 5
    private var fastReconnectAttempts = 0
    private var pendingRetry: Runnable? = null
    private var authRefreshInFlight = false

    /**
     * The item a fresh token was already tried for, by media id: the item
     * object itself is replaced by every retry and artwork update, so a check
     * by object never matched, and a stream the server keeps refusing was
     * retried without end.
     */
    private var authRetryUsedForMediaId: String? = null

    /**
     * Moves on with every play, pause and stop: a token mint or a retry that
     * was started before one of those is dropped when it comes back.
     */
    private var generation = 0

    /** True when the engine asked us to park because the network is gone. */
    private var parkedWaitingForNetwork = false

    private val serverListener: (Boolean) -> Unit = { answered ->
        if (answered) mainHandler.post { if (parkedWaitingForNetwork) retryParked() }
    }

    /** Tracks the player ExoPlayer instance for the network-monitor wake-up. */
    private var pendingPlayerRef: ExoPlayer? = null

    init {
        SamoServerAddress.addListener(serverListener)
    }

    // ---------------- Waiting for bytes ----------------

    /** Since when the player has been waiting for audio. 0: it is not. */
    private var bufferingSince = 0L

    /** How long it had already waited earlier in the same song. */
    private var bufferedBeforeMs = 0L
    private var bufferingItemId: String? = null
    private var passedOver = 0
    private var shownWhileBuffering = Mode.Normal

    private val bufferingCheck = Runnable { pendingPlayerRef?.let(::checkBuffering) }

    /** Called on every change of the player's state or current item. */
    fun onPlayerState(player: ExoPlayer) {
        pendingPlayerRef = player
        // Played while parked (the notification, a headset): try now, not at
        // the next look, which no longer comes while paused.
        if (parkedWaitingForNetwork && player.playWhenReady && pendingRetry == null) {
            retryParked()
        }
        val now = SystemClock.elapsedRealtime()
        val itemId = player.currentMediaItem?.mediaId
        if (itemId != bufferingItemId) {
            bufferingItemId = itemId
            bufferedBeforeMs = 0
            if (bufferingSince != 0L) bufferingSince = now
        }
        val buffering = player.playWhenReady && player.playbackState == Player.STATE_BUFFERING
        if (buffering && bufferingSince == 0L) {
            bufferingSince = now
            shownWhileBuffering = Mode.Normal
            mainHandler.postDelayed(bufferingCheck, BUFFERING_CHECK_MS)
        } else if (!buffering && bufferingSince != 0L) {
            bufferedBeforeMs += now - bufferingSince
            bufferingSince = 0L
            mainHandler.removeCallbacks(bufferingCheck)
            if (shownWhileBuffering != Mode.Normal && player.playerError == null) {
                host.applyRecoveryMode(Mode.Normal)
            }
        }
    }

    private fun checkBuffering(player: ExoPlayer) {
        if (bufferingSince == 0L) return
        val thisTime = SystemClock.elapsedRealtime() - bufferingSince
        val item = player.currentMediaItem
        val awaitsServer = item != null && SamoTracks.awaitsServer(context, item)
        val noLink = awaitsServer && (
            !SamoNetworkMonitor.isOnline(context) ||
                SamoTracks.store(context).silentForMs() >= SILENT_LINK_MS
        )
        val tooSlow = bufferedBeforeMs + thisTime >= SLOW_LINK_MS
        if ((noLink || tooSlow) && skipTo(player, onThePhone = true)) return
        if (thisTime >= GIVE_UP_WAITING_MS) {
            // The player keeps the phone awake for as long as it wants to play.
            Log.i("SamoAudio", "nothing to play for ${thisTime / 60_000} min; pausing")
            player.pause()
            return
        }
        // Nothing else to play. It goes on by itself; say what it waits for.
        val mode = if (noLink) Mode.WaitingForNetwork else Mode.Normal
        if (mode != shownWhileBuffering) {
            shownWhileBuffering = mode
            host.applyRecoveryMode(mode)
        }
        mainHandler.postDelayed(bufferingCheck, BUFFERING_CHECK_MS)
    }

    /**
     * Goes on with the next song in the queue that can be played: one that is
     * [onThePhone], from the top again if need be, or else any the server has not
     * refused. Music only; nobody wants the middle of a podcast to turn into
     * another one.
     */
    private fun skipTo(player: ExoPlayer, onThePhone: Boolean): Boolean {
        if (host.currentSource?.source != "music") return false
        val timeline = player.currentTimeline
        if (passedOver >= timeline.windowCount) return false
        val goRound = onThePhone || player.repeatMode == Player.REPEAT_MODE_ALL
        val repeat = if (goRound) Player.REPEAT_MODE_ALL else Player.REPEAT_MODE_OFF
        val window = Timeline.Window()
        var index = player.currentMediaItemIndex
        for (step in 1 until timeline.windowCount) {
            index = timeline.getNextWindowIndex(index, repeat, false)
            if (index == C.INDEX_UNSET) return false
            val item = timeline.getWindow(index, window).mediaItem
            val key = SamoTrackKey.parse(item.localConfiguration?.customCacheKey) ?: continue
            val playable = if (onThePhone) {
                SamoTracks.localUri(context, key) != null
            } else {
                !SamoTracks.isRefused(context, key)
            }
            if (!playable) continue
            passedOver++
            Log.i("SamoAudio", "cannot play ${player.currentMediaItem?.mediaId}; on to index=$index")
            if (onThePhone) {
                Toast.makeText(context, "No connection. Playing what’s on this phone.", Toast.LENGTH_SHORT).show()
            }
            dropPendingRetry()
            parkedWaitingForNetwork = false
            host.applyRecoveryMode(Mode.Normal)
            player.seekTo(index, 0L)
            player.prepare()
            return true
        }
        return false
    }

    // ---------------- Errors ----------------

    /**
     * Called by the engine from its `onPlayerError` listener. Returns true if
     * recovery took the error; the engine should not surface it. Returns false
     * if recovery declines (parse error after HLS rescue already tried, etc.);
     * the engine should bubble the error to JS.
     */
    fun handlePlayerError(
        resolvedPlayer: ExoPlayer,
        error: PlaybackException,
    ): Boolean {
        val item = host.currentMediaItem ?: return false
        pendingPlayerRef = resolvedPlayer

        // 1) HLS-relabel rescue. Some live/HLS streams arrive with the wrong
        //    Content-Type; ExoPlayer's default sniffer rejects them. Re-prepare
        //    as HLS once. If the relabel was already tried for this source,
        //    fall through to the other classifiers.
        if (
            error.errorCode in hlsFallbackErrorCodes &&
            !host.currentHlsFallbackAttempted
        ) {
            host.currentHlsFallbackAttempted = true
            val relabeled = item.buildUpon()
                .setMimeType(MimeTypes.APPLICATION_M3U8)
                .build()
            host.currentMediaItem = relabeled
            Log.w("SamoAudio", "HLS relabel retry for ${error.errorCodeName}")
            cancelPendingRetry()
            host.applyRecoveryMode(Mode.Recovering)
            prepareFromSavedPosition(resolvedPlayer, relabeled, 0L)
            return true
        }

        // 2) Auth (401/403) — refresh token, retry once with the new URL.
        if (isAuthFailure(error)) {
            return handleAuthFailure(resolvedPlayer, item)
        }

        // 3) Network class — branch on whether the network is actually up.
        if (error.errorCode in networkClassErrorCodes || isProbablyNetworkClass(error)) {
            if (isRefusal(error) && skipTo(resolvedPlayer, onThePhone = false)) return true
            if (!SamoNetworkMonitor.isOnline(context)) {
                // Songs wait for the link without failing, so what failed is this
                // song's own file. The others do not need the network either.
                if (skipTo(resolvedPlayer, onThePhone = true)) return true
                Log.i(
                    "SamoAudio",
                    "playback parked: waiting for network (${error.errorCodeName})",
                )
                parkRecovery(Mode.WaitingForNetwork)
                return true
            }
            return scheduleFastRetry(resolvedPlayer, error)
        }

        return skipTo(resolvedPlayer, onThePhone = false)
    }

    /** A successful play-through resets the budget; the next failure gets a
     *  fresh full set of attempts. */
    fun onPlaybackHealthy() {
        fastReconnectAttempts = 0
        passedOver = 0
        authRetryUsedForMediaId = null
        if (parkedWaitingForNetwork) {
            // Player started playing without going through our retry path —
            // a JS-initiated play() probably re-prepared the item. Drop the
            // park flag so future error handling starts fresh.
            parkedWaitingForNetwork = false
        }
    }

    fun cancelPendingRetry() {
        dropPendingRetry()
        generation += 1
        fastReconnectAttempts = 0
        // A user-driven action (play, resume, stop) is asking us to drop any
        // parked state. The network-restored listener will be a no-op until
        // [parkRecovery] sets the flag again on the next failure.
        parkedWaitingForNetwork = false
    }

    private fun dropPendingRetry() {
        pendingRetry?.let { mainHandler.removeCallbacks(it) }
        pendingRetry = null
    }

    fun release() {
        cancelPendingRetry()
        mainHandler.removeCallbacks(bufferingCheck)
        SamoServerAddress.removeListener(serverListener)
        pendingPlayerRef = null
    }

    private fun handleAuthFailure(
        resolvedPlayer: ExoPlayer,
        item: MediaItem,
    ): Boolean {
        if (authRetryUsedForMediaId == item.mediaId) {
            // We already minted a fresh token for this item once and it STILL
            // came back 401. The bearer is dead — surface to JS instead of
            // hammering the auth endpoint.
            Log.w("SamoAudio", "auth retry already used for current item; surfacing")
            parkRecovery(Mode.StaleAuth)
            return true
        }
        if (authRefreshInFlight) {
            // Another auth refresh is in flight; the recovery from that one
            // will set everything straight. Don't pile on.
            return true
        }
        val sourceUrl = item.localConfiguration?.uri?.toString() ?: return false
        val claim = host.currentCredentialClaim
        if (claim == null) {
            // Nothing says which server this came from — we can't mint here.
            // Surface so JS can refresh and reissue play().
            parkRecovery(Mode.StaleAuth)
            return true
        }

        authRefreshInFlight = true
        host.applyRecoveryMode(Mode.Recovering)
        val started = generation
        SamoNativeStreamUrl.refreshUrlAuthAsync(context, sourceUrl, claim) { result ->
            mainHandler.post {
                authRefreshInFlight = false
                // The item as it is now: an artwork update may have replaced it.
                val current = host.currentMediaItem
                if (started != generation || current?.mediaId != item.mediaId) {
                    // Source switched out from under us while we were minting;
                    // discard, the new prepare path owns it.
                    return@post
                }
                when (result) {
                    is SamoNativeStreamUrl.RefreshResult.Ready -> {
                        val newUrl = result.item["url"] as? String
                        if (newUrl.isNullOrBlank()) {
                            parkRecovery(Mode.Error)
                            return@post
                        }
                        authRetryUsedForMediaId = item.mediaId
                        val refreshedItem = current.buildUpon()
                            .setUri(Uri.parse(newUrl))
                            .build()
                        host.currentMediaItem = refreshedItem
                        val savedPositionMs =
                            computeSavedPositionMs(resolvedPlayer, refreshedItem)
                        prepareFromSavedPosition(
                            resolvedPlayer,
                            refreshedItem,
                            savedPositionMs,
                        )
                    }
                    is SamoNativeStreamUrl.RefreshResult.MintFailed -> {
                        when (result.reason) {
                            SamoNativeStreamUrl.MintFailureReason.Network -> {
                                Log.i(
                                    "SamoAudio",
                                    "auth refresh hit network error; parking for network",
                                )
                                parkRecovery(Mode.WaitingForNetwork)
                            }
                            SamoNativeStreamUrl.MintFailureReason.Auth -> {
                                Log.w("SamoAudio", "bearer rejected during auth refresh")
                                parkRecovery(Mode.StaleAuth)
                            }
                            SamoNativeStreamUrl.MintFailureReason.SignedOut -> {
                                // Signed out of this item's server: there is no
                                // session to mint with, and the one it was
                                // stamped with is not ours to present any more.
                                Log.w("SamoAudio", "no session for the current item's server")
                                parkRecovery(Mode.StaleAuth)
                            }
                            SamoNativeStreamUrl.MintFailureReason.Server -> {
                                parkRecovery(Mode.Error)
                            }
                        }
                    }
                    is SamoNativeStreamUrl.RefreshResult.NotApplicable -> {
                        // Auth error on a non-Samo URL — nothing we can do
                        // natively. Bubble up.
                        parkRecovery(Mode.Error)
                    }
                }
            }
        }
        return true
    }

    private fun scheduleFastRetry(
        resolvedPlayer: ExoPlayer,
        error: PlaybackException,
    ): Boolean {
        val item = host.currentMediaItem ?: return false
        if (fastReconnectAttempts >= maxFastReconnectAttempts) {
            if (isProbablyNetworkClass(error)) {
                // The device's network is UP and the server keeps answering
                // with an HTTP error (5xx from the Samo proxy — e.g. it can't
                // reach the podcast CDN). Waiting for a network event would
                // never resolve that; parking as "waiting for network" showed
                // the user an infinite silent spinner while their connection
                // was fine. Surface a real error instead.
                Log.w(
                    "SamoAudio",
                    "server error persisted after retries (${error.errorCodeName}); surfacing",
                )
                parkRecovery(Mode.Error)
                return true
            }
            // On a network, but the server cannot be reached over it. Look again
            // now and then, and at once when the phone changes networks.
            Log.i(
                "SamoAudio",
                "fast reconnect budget exhausted (${error.errorCodeName}); parking",
            )
            parkRecovery(Mode.WaitingForNetwork)
            return true
        }

        fastReconnectAttempts += 1
        val attempt = fastReconnectAttempts
        val savedPositionMs = computeSavedPositionMs(resolvedPlayer, item)
        Log.w(
            "SamoAudio",
            "network retry $attempt/$maxFastReconnectAttempts (${error.errorCodeName}) at ${savedPositionMs}ms",
        )

        val delayMs = when (attempt) {
            1 -> 500L
            2 -> 1_500L
            3 -> 3_000L
            else -> 5_000L
        }

        host.applyRecoveryMode(Mode.Recovering)
        retryLater(delayMs) {
            // The item as it is now: an artwork update may have replaced it.
            val current = host.currentMediaItem
            if (current?.mediaId == item.mediaId) {
                prepareFromSavedPosition(resolvedPlayer, current, savedPositionMs)
            }
        }
        return true
    }

    private fun retryLater(delayMs: Long, retry: () -> Unit) {
        dropPendingRetry()
        val runnable = Runnable {
            pendingRetry = null
            retry()
        }
        pendingRetry = runnable
        mainHandler.postDelayed(runnable, delayMs)
    }

    private fun parkRecovery(mode: Mode) {
        // Signed out, or refused: what is on the phone still plays.
        if (mode == Mode.StaleAuth && pendingPlayerRef?.let { skipTo(it, onThePhone = true) } == true) {
            return
        }
        cancelPendingRetry()
        parkedWaitingForNetwork = mode == Mode.WaitingForNetwork
        host.applyRecoveryMode(mode)
        if (parkedWaitingForNetwork) retryLater(PARKED_RETRY_MS, ::retryParked)
    }

    private fun retryParked() {
        val player = pendingPlayerRef ?: return
        // Paused while parked: it goes on when the user says so, not by itself
        // (onPlayerState sees the play), and nothing is looked at meanwhile.
        if (!player.playWhenReady) {
            dropPendingRetry()
            return
        }
        if (!SamoNetworkMonitor.isOnline(context)) {
            retryLater(PARKED_RETRY_MS, ::retryParked)
            return
        }
        parkedWaitingForNetwork = false
        dropPendingRetry()
        retryFromSavedPosition(player)
    }

    private fun retryFromSavedPosition(resolvedPlayer: ExoPlayer) {
        val item = host.currentMediaItem ?: return
        val savedPositionMs = computeSavedPositionMs(resolvedPlayer, item)
        Log.i(
            "SamoAudio",
            "trying again: ${host.currentSource?.source} at ${savedPositionMs}ms",
        )
        host.applyRecoveryMode(Mode.Recovering)
        prepareFromSavedPosition(resolvedPlayer, item, savedPositionMs)
    }

    private fun prepareFromSavedPosition(
        resolvedPlayer: ExoPlayer,
        item: MediaItem,
        savedPositionMs: Long,
    ) {
        val currentIndex = resolvedPlayer.currentMediaItemIndex
        if (
            resolvedPlayer.mediaItemCount > 1 &&
            currentIndex >= 0 &&
            currentIndex < resolvedPlayer.mediaItemCount
        ) {
            // The player holds the real multi-item playlist (music/podcast
            // queue). stop()+clearMediaItems() here would silently collapse it
            // to single-item mode for the rest of the session — every later
            // Next degrades from an atomic playlist step to a full
            // mint+teardown+rebuild, and gapless prebuffering is lost. That
            // collapse compounding over hours was a big part of "playback gets
            // worse the longer the app is open." Swap the (possibly URL-
            // refreshed) item in place and re-prepare with the playlist intact.
            resolvedPlayer.replaceMediaItem(currentIndex, item)
            resolvedPlayer.seekTo(currentIndex, savedPositionMs.coerceAtLeast(0L))
            resolvedPlayer.prepare()
        } else {
            resolvedPlayer.stop()
            resolvedPlayer.clearMediaItems()
            resolvedPlayer.setMediaItem(item)
            resolvedPlayer.prepare()
            if (savedPositionMs > 0) {
                resolvedPlayer.seekTo(savedPositionMs)
            }
        }
        if (savedPositionMs > 0) {
            host.lastKnownPlaybackPositionMs = savedPositionMs
            host.lastKnownPlaybackMediaId = item.mediaId
        }
    }

    private fun computeSavedPositionMs(player: ExoPlayer, item: MediaItem): Long {
        val isLive = host.currentSource?.source == "radio"
        if (isLive) return 0L
        val fromPlayer = player.currentPosition.coerceAtLeast(0L)
        // Only honor the remembered position when it was observed on THIS item;
        // a cross-item max would resume the new track at the old track's time.
        val remembered =
            if (host.lastKnownPlaybackMediaId == item.mediaId) {
                host.lastKnownPlaybackPositionMs
            } else {
                0L
            }
        return maxOf(fromPlayer, remembered)
    }

    private fun isAuthFailure(error: PlaybackException): Boolean {
        if (error.errorCode == PlaybackException.ERROR_CODE_IO_NO_PERMISSION) {
            return true
        }
        if (error.errorCode != PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS) {
            return false
        }
        val httpCause = collectCauses(error)
            .filterIsInstance<HttpDataSource.InvalidResponseCodeException>()
            .firstOrNull()
            ?: return false
        return httpCause.responseCode == 401 || httpCause.responseCode == 403
    }

    /** The server answered, and the answer is that there is no such file. */
    private fun isRefusal(error: PlaybackException): Boolean =
        collectCauses(error)
            .filterIsInstance<HttpDataSource.InvalidResponseCodeException>()
            .any { it.responseCode == 404 || it.responseCode == 410 }

    private fun isProbablyNetworkClass(error: PlaybackException): Boolean {
        // ERROR_CODE_IO_BAD_HTTP_STATUS that isn't 401/403 — treat as transient
        // network/server (502/503 from a flaky reverse proxy is the canonical
        // case). The fast-retry budget covers it without burning the auth path.
        if (error.errorCode == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS) return true
        return false
    }

    private fun collectCauses(error: Throwable): Sequence<Throwable> = sequence {
        var cursor: Throwable? = error
        val seen = mutableSetOf<Throwable>()
        while (cursor != null && cursor !in seen) {
            seen.add(cursor)
            yield(cursor)
            cursor = cursor.cause
        }
    }

    private companion object {
        const val BUFFERING_CHECK_MS = 1_500L

        /** A server woken from sleep can take this long over its first byte. */
        const val SILENT_LINK_MS = 10_000L

        /** Waited this long over one song, in all: the link cannot keep up. */
        const val SLOW_LINK_MS = 20_000L
        const val GIVE_UP_WAITING_MS = 30 * 60_000L
        const val PARKED_RETRY_MS = 15_000L
    }
}
