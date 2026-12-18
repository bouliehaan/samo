package app.samo.android.audio

import android.content.Context
import android.util.Log
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * Native Samo stream URL operations. The engine asks two things of this:
 *
 *  1. "Give me a usable URL for this queue item." — at every play(), and every
 *     auto-advance. Always mints a fresh stream token so the player never gets
 *     handed a 30-minute-old URL that will 401 ten seconds later.
 *
 *  2. "I got a 401 on this URL; mint a new token and give me a new URL." — used
 *     by recovery on auth-class errors. Token expiry mid-track is the canonical
 *     symptom that motivated this entire flow.
 *
 * Failure modes are classified rather than silently returning the original URL.
 * That used to be the load-bearing band-aid behind the "podcast dies in the
 * pocket" bug: the original URL's token was already stale, so handing it back
 * to ExoPlayer just produced the same 401 → reconnect loop → give up cycle.
 * The caller now sees [RefreshResult.MintFailed] and can choose to wait on the
 * network monitor instead of burning attempts.
 *
 * Phase 2 PROPER: when the queue item carries `samoProgressKind` +
 * `samoProgressTargetId`, this object builds the stream + artwork URLs from
 * scratch (instead of just replacing the `stream_token` query param on the
 * JS-built URL). That lets the catalog reader pick the freshest artwork target
 * — e.g. a music track's CURRENT album cover — and survives a stale URL on a
 * long-resident queue item.
 */
internal object SamoNativeStreamUrl {
    private const val TAG = "SamoNativeStream"
    // Several at once: one thread made every tap wait behind the taps before
    // it, each up to a connect timeout on a server that had gone. Results that
    // arrive after a newer command are dropped by the engine's command id.
    private val refreshExecutor =
        ThreadPoolExecutor(4, 4, 30, TimeUnit.SECONDS, LinkedBlockingQueue())
            .apply { allowCoreThreadTimeOut(true) }

    enum class MintFailureReason {
        /** Could not reach the server (DNS, connect, read timeout). */
        Network,

        /** Server responded with 401/403 — the stored bearer token is bad. */
        Auth,

        /** Server responded with 5xx or unexpected body shape. */
        Server,

        /** The device holds no session for the item's server, so there is
         *  nothing to mint with — see [SamoSessionCredentials]. */
        SignedOut,
    }

    sealed class RefreshResult {
        /** URL was refreshed (or already fresh) and is safe to hand to ExoPlayer. */
        data class Ready(val item: HashMap<String, Any?>) : RefreshResult()

        /** Refresh failed. The original item is included for callers that
         *  want to bubble back to JS with the legacy URL — but the recovery
         *  layer should NOT just play the original; it should react to
         *  [reason]. */
        data class MintFailed(
            val reason: MintFailureReason,
            val originalItem: HashMap<String, Any?>,
        ) : RefreshResult()

        /** This URL is not a Samo stream URL; pass through unchanged (radio,
         *  offline file, etc.). */
        data class NotApplicable(val item: HashMap<String, Any?>) : RefreshResult()
    }

    fun refreshQueueItemAsync(
        context: Context,
        item: HashMap<String, Any?>,
        onResult: (RefreshResult) -> Unit,
    ) {
        refreshExecutor.execute {
            onResult(refreshQueueItem(context, item))
        }
    }

    /**
     * Make sure the token cache holds a live token for the session [claim]
     * resolves to, minting on the executor when it's stale/absent. [onDone]
     * runs on the executor thread with that session when a usable token
     * exists afterwards, else null. Powers the long-session artwork
     * freshener: a 3-hour episode never crosses a track transition, so the
     * transition-time freshen never runs — this is the periodic equivalent
     * for the CURRENT item.
     */
    fun ensureFreshTokenAsync(
        context: Context,
        claim: SamoSessionCredentials.Claim,
        onDone: (SamoSessionCredentials.Resolution.Usable?) -> Unit,
    ) {
        refreshExecutor.execute {
            val session = SamoSessionCredentials.resolve(context, claim)
                as? SamoSessionCredentials.Resolution.Usable
            if (session == null) {
                onDone(null)
                return@execute
            }
            val result = mintStreamToken(session.serverUrl, session.credential)
            onDone(session.takeIf { result is MintResult.Success })
        }
    }

    /**
     * Blocking variant for callers already on a worker thread (the download
     * worker). Cache-first; [forceFresh] invalidates first — the 401-recovery
     * path. Returns null when a live token is in the cache afterwards, and
     * otherwise why there isn't one.
     */
    fun ensureFreshTokenBlocking(
        serverUrl: String,
        bearer: String,
        forceFresh: Boolean = false,
    ): MintFailureReason? =
        (mintStreamToken(serverUrl, bearer, forceFresh) as? MintResult.Failed)?.reason

    fun refreshQueueItem(context: Context, item: HashMap<String, Any?>): RefreshResult {
        val kind = item.optionalString("samoProgressKind")
        val targetId = item.optionalString("samoProgressTargetId")

        // A downloaded item plays from a local file:// / content:// URI and needs
        // no stream token. resolveOfflinePlayable (JS) swaps url -> localUri but
        // KEEPS serverUrl/bearer/samoProgressKind/samoProgressTargetId on the
        // item, which would otherwise drive the buildFromKindAndTarget path below
        // to REBUILD url as the network stream URL — re-streaming a track the user
        // already downloaded (wasting bandwidth, and stalling a background
        // auto-advance entirely when the device is offline-but-mint-attempted).
        // Leave the local URI untouched so offline playback survives the advance.
        val existingUrl = item.optionalString("url")
        if (existingUrl != null && isLocalPlaybackUrl(existingUrl)) {
            return RefreshResult.NotApplicable(item)
        }
        val isKindItem = kind != null && targetId != null
        if (!isKindItem && (existingUrl == null || !isSamoStreamUrl(existingUrl))) {
            // Radio, a direct podcast enclosure, anything that is not Samo:
            // there is no stream token to mint for it.
            return RefreshResult.NotApplicable(item)
        }

        // Mint against the session the device holds NOW for this item's
        // server, never the one the item was stamped with. A queue outlives its
        // session: disconnect, sign in again, and every item still carries the
        // token that sign-out revoked. The item leaves carrying the session it
        // was refreshed with, so the recovery, progress and artwork paths that
        // read it next agree with the URL they are looking at.
        val session = SamoSessionCredentials.resolve(context, item.samoCredentialClaim())
            as? SamoSessionCredentials.Resolution.Usable
        if (session == null) {
            Log.w(TAG, "no session for ${item.optionalString("id")}; nothing to mint with")
            return RefreshResult.MintFailed(MintFailureReason.SignedOut, item)
        }
        val serverUrl = session.serverUrl
        val bearer = session.credential
        val stamped = HashMap(item).apply {
            put("serverUrl", serverUrl)
            put("serverBearerToken", bearer)
        }

        // Phase 2 PROPER: when the item carries the kind + target id, build the
        // URL from scratch instead of patching a JS-supplied URL. This is the
        // native authoritative path — survives a stale `url`, picks the
        // freshest artwork target via the catalog, and doesn't need the JS
        // payload's `url` field at all (though we still honor it as a fallback
        // when minting the new URL succeeds but the catalog can't resolve
        // artwork).
        if (kind != null && targetId != null) {
            return buildFromKindAndTarget(context, stamped, serverUrl, bearer, kind, targetId)
        }

        // Fallback: token-substitution on a JS-supplied URL. This is the path
        // pre-Phase-2-PROPER items take. `existingUrl` is a Samo URL here.
        val url = existingUrl ?: return RefreshResult.NotApplicable(item)

        return when (val mint = mintStreamToken(serverUrl, bearer)) {
            is MintResult.Success -> {
                val refreshed = HashMap(stamped)
                // Re-home before substituting the token.
                //
                // replaceStreamToken rebuilds the URL from its existing
                // authority, so it refreshes the credential while faithfully
                // preserving a host that may no longer be reachable. A queue
                // built on the LAN names 192.168.x; carry the phone onto mobile
                // data or a guest network and the token is minted against the
                // REMOTE serverUrl (that part already worked) while the URL
                // ExoPlayer opens still points at the LAN — so playback sits
                // there loading forever against an unroutable address, with no
                // error to show for it.
                //
                // rehomeUrl was written for precisely this case — its own
                // comment names "a mirrored queue item" — but was only ever
                // wired into SamoDownloadWorker. serverUrl is the authoritative
                // current endpoint, so every URL on the item follows it.
                val homedUrl = rehomeUrl(url, serverUrl) ?: url
                refreshed["url"] = replaceStreamToken(homedUrl, mint.token)
                item.optionalString("castUrl")?.let { castUrl ->
                    if (isSamoStreamUrl(castUrl)) {
                        val homedCastUrl = rehomeUrl(castUrl, serverUrl) ?: castUrl
                        refreshed["castUrl"] = replaceStreamToken(homedCastUrl, mint.token)
                    }
                }
                item.optionalString("artworkUrl")?.let { artworkUrl ->
                    if (isSamoStreamUrl(artworkUrl)) {
                        val homedArtworkUrl = rehomeUrl(artworkUrl, serverUrl) ?: artworkUrl
                        refreshed["artworkUrl"] = replaceStreamToken(homedArtworkUrl, mint.token)
                    }
                }
                RefreshResult.Ready(refreshed)
            }
            is MintResult.Failed -> RefreshResult.MintFailed(mint.reason, stamped)
        }
    }

    /**
     * Re-mints a token for an URL that's already known to be Samo and known to
     * have failed with an auth error, against the session the device holds
     * now for [claim]'s server. Returns the URL — on that session's address —
     * with the new token if we got one, or a classified failure otherwise.
     */
    fun refreshUrlAuthAsync(
        context: Context,
        url: String,
        claim: SamoSessionCredentials.Claim,
        onResult: (RefreshResult) -> Unit,
    ) {
        refreshExecutor.execute {
            if (!isSamoStreamUrl(url)) {
                val item = HashMap<String, Any?>().apply { put("url", url) }
                onResult(RefreshResult.NotApplicable(item))
                return@execute
            }
            val session = SamoSessionCredentials.resolve(context, claim)
                as? SamoSessionCredentials.Resolution.Usable
            if (session == null) {
                val item = HashMap<String, Any?>().apply { put("url", url) }
                onResult(RefreshResult.MintFailed(MintFailureReason.SignedOut, item))
                return@execute
            }
            // 401-recovery: the cached token is the one that just failed.
            when (
                val mint = mintStreamToken(session.serverUrl, session.credential, forceFresh = true)
            ) {
                is MintResult.Success -> {
                    val homedUrl = rehomeUrl(url, session.serverUrl) ?: url
                    val item = HashMap<String, Any?>().apply {
                        put("url", replaceStreamToken(homedUrl, mint.token))
                    }
                    onResult(RefreshResult.Ready(item))
                }
                is MintResult.Failed -> {
                    val item = HashMap<String, Any?>().apply { put("url", url) }
                    onResult(RefreshResult.MintFailed(mint.reason, item))
                }
            }
        }
    }

    /** True when [url] looks like a Samo `/api/v1/…` stream URL. */
    fun isSamoStreamUrl(url: String): Boolean =
        try {
            URL(url).path.contains("/api/v1/")
        } catch (_: Exception) {
            false
        }

    /**
     * True when [url] points at an on-device file rather than the network — a
     * downloaded track (`file://`) or a SAF tree document (`content://`). These
     * play offline and never need a minted stream token.
     */
    private fun isLocalPlaybackUrl(url: String): Boolean =
        url.startsWith("file:", ignoreCase = true) || url.startsWith("content:", ignoreCase = true)

    /**
     * Move a Samo URL onto a different origin, keeping its path and query.
     *
     * The Kotlin twin of `finalizeSamoMediaUrl`. A URL minted while the app was
     * on the LAN names the LAN address, and stays that way in whatever outlived
     * the trip home — a queued download, a mirrored queue item. Once the app is
     * reaching the same server on its remote address, that URL is unreachable
     * while the resource behind it is perfectly available; re-pointing it costs
     * one parse. Returns null when there is nothing to do, so callers can keep
     * their original string.
     */
    fun rehomeUrl(url: String?, serverUrl: String?): String? {
        if (url.isNullOrBlank() || serverUrl.isNullOrBlank()) return null
        return try {
            val target = URL(serverUrl.trimEnd('/'))
            val current = URL(url)
            if (current.protocol == target.protocol && current.authority == target.authority) {
                return null
            }
            val suffix = buildString {
                append(current.path)
                current.query?.let { append("?").append(it) }
            }
            "${serverUrl.trimEnd('/')}$suffix"
        } catch (_: Exception) {
            null
        }
    }

    /**
     * Cache-only token refresh for a Samo media URL — safe on the main thread
     * (never touches the network). Returns the URL on [serverUrl]'s address
     * with the cached token substituted, or null when there's nothing to do
     * (non-Samo URL, missing credentials, cache miss, or the URL is already
     * current). Used at playlist transitions to keep the NOTIFICATION artwork
     * URL alive past the ~30-minute token TTL: the track's own stream open
     * just minted through [SamoResolvingDataSource], so the cache is warm
     * exactly when this runs.
     */
    fun freshenUrlTokenFromCache(url: String?, serverUrl: String?, bearer: String?): String? {
        if (url.isNullOrBlank() || serverUrl.isNullOrBlank() || bearer.isNullOrBlank()) {
            return null
        }
        if (!isSamoStreamUrl(url)) {
            return null
        }
        val token = SamoStreamTokenCache.get(serverUrl, bearer) ?: return null
        val refreshed = try {
            // The token is only good on the address it was minted for.
            replaceStreamToken(rehomeUrl(url, serverUrl) ?: url, token)
        } catch (_: Exception) {
            return null
        }
        return if (refreshed == url) null else refreshed
    }

    /**
     * Stable identity for a piece of artwork regardless of which stream token
     * its URL happens to carry — the Kotlin twin of the JS
     * `canonicalArtworkKey`. Cache bitmaps under THIS, never under the raw
     * URL: a token rotation must be a cache HIT for a cover we already
     * decoded, not a re-download keyed by a string that changes every ~25
     * minutes (and 401s once the old token dies).
     */
    fun canonicalArtworkCacheKey(url: String): String =
        try {
            val parsed = URL(url)
            val retained = parsed.query
                ?.split("&")
                ?.filter { part -> part.isNotBlank() && !part.startsWith("stream_token=") }
                ?.joinToString("&")
                .orEmpty()
            buildString {
                append(parsed.protocol).append("://").append(parsed.authority).append(parsed.path)
                if (retained.isNotEmpty()) {
                    append('?').append(retained)
                }
            }
        } catch (_: Exception) {
            url
        }

    // -----------------------------------------------------------------------
    // Phase 2 PROPER: native URL builders.
    //
    // These mirror the JS builders in `packages/core/src/server/server-samo.ts`
    // exactly — same paths, same query-param shape, same encodeURIComponent
    // semantics. The on-server route table is the contract; both sides must
    // agree.
    // -----------------------------------------------------------------------

    /**
     * `${serverUrl}/api/v1/music/tracks/{trackId}/stream?stream_token=…`
     */
    fun buildMusicTrackStreamUrl(serverUrl: String, trackId: String, token: String): String =
        buildStreamUrl(serverUrl, "/music/tracks/${encodeSamoId(trackId)}/stream", token)

    /**
     * `${serverUrl}/api/v1/audiobooks/{bookId}/stream?mediaFileId=…&offsetSeconds=…&stream_token=…`
     *
     * `bookId` is the audiobook id; `mediaFileId` picks which file in the
     * per-book manifest is being streamed. The JS player owns the file
     * iteration (the queue carries one item per file), so this builder is the
     * inverse of `buildSamoAudiobookQueueFromFiles` in mobile-playback.ts.
     */
    fun buildAudiobookStreamUrl(
        serverUrl: String,
        bookId: String,
        token: String,
        mediaFileId: String? = null,
        offsetSeconds: Long? = null,
        progressSeconds: Double? = null,
        disc: Int? = null,
    ): String =
        buildStreamUrl(
            serverUrl,
            // Audiobook ids are server-assigned UUIDs / ULIDs — no encoding
            // needed but we encode for parity with the JS builder (which uses
            // the raw value because the JS builder accepts the same shape).
            "/audiobooks/$bookId/stream",
            token,
            extraQuery = buildMap {
                if (mediaFileId != null) put("mediaFileId", mediaFileId)
                if (offsetSeconds != null) put("offsetSeconds", offsetSeconds.toString())
                // Keep sub-second precision (the server seeks frame-accurately, so
                // flooring would cost up to a second). Format like JS String() —
                // integral values drop the trailing `.0` to match the JS builder.
                if (progressSeconds != null) put("progressSeconds", formatSeconds(progressSeconds))
                if (disc != null) put("disc", disc.toString())
            },
        )

    /** Format a fractional second like JS `String(n)`: `600.0` -> "600", `12.5` -> "12.5". */
    private fun formatSeconds(value: Double): String =
        if (value.isFinite() && value == Math.floor(value)) {
            value.toLong().toString()
        } else {
            value.toString()
        }

    /**
     * `${serverUrl}/api/v1/podcasts/episodes/{episodeId}/stream?stream_token=…`
     */
    fun buildPodcastEpisodeStreamUrl(serverUrl: String, episodeId: String, token: String): String =
        buildStreamUrl(serverUrl, "/podcasts/episodes/$episodeId/stream", token)

    /**
     * `${serverUrl}/api/v1/music/albums/{albumId}/cover?stream_token=…`
     */
    fun buildMusicAlbumCoverUrl(serverUrl: String, albumId: String, token: String): String =
        buildStreamUrl(serverUrl, "/music/albums/${encodeSamoId(albumId)}/cover", token)

    /**
     * `${serverUrl}/api/v1/audiobooks/{bookId}/cover?stream_token=…`
     */
    fun buildAudiobookCoverUrl(serverUrl: String, bookId: String, token: String): String =
        buildStreamUrl(serverUrl, "/audiobooks/$bookId/cover", token)

    /**
     * `${serverUrl}/api/v1/podcasts/shows/{showId}/cover?stream_token=…`
     */
    fun buildPodcastShowCoverUrl(serverUrl: String, showId: String, token: String): String =
        buildStreamUrl(serverUrl, "/podcasts/shows/$showId/cover", token)

    /**
     * `${serverUrl}/api/v1/media/images/{imageId}/image?stream_token=…`
     *
     * Higher-fidelity than the entity-cover routes when the catalog has a
     * scanned metadata image id (`image_*`) — the cover routes return the
     * entity's downscaled cover blob.
     */
    fun buildMetadataImageUrl(serverUrl: String, imageId: String, token: String): String =
        buildStreamUrl(serverUrl, "/media/images/${encodeSamoId(imageId)}/image", token)

    /**
     * Resolve a fresh artwork URL for a queue item, preferring the catalog's
     * metadata image when present and falling back to the entity cover route
     * by kind. Returns null when the catalog can't resolve anything — callers
     * should then keep the JS-supplied artwork URL with a refreshed token.
     */
    fun buildArtworkUrlForKind(
        context: Context,
        serverUrl: String,
        contentSourceId: String,
        kind: String,
        targetId: String,
        token: String,
    ): String? {
        return when (kind) {
            "music-track" -> {
                // Track-level metadata image wins (per-track embedded art); else
                // the album cover; else null.
                SamoCatalogDb.findArtworkImageIdForTrack(context, contentSourceId, targetId)
                    ?.let { return buildMetadataImageUrl(serverUrl, it, token) }
                val albumId = SamoCatalogDb.findAlbumIdForTrack(context, contentSourceId, targetId)
                if (albumId != null) buildMusicAlbumCoverUrl(serverUrl, albumId, token) else null
            }
            "audiobook" -> {
                // Audiobook cover is a known entity route — no catalog lookup
                // required. The catalog metadata image (when present) wins on
                // a re-scan, so we still consult it.
                SamoCatalogDb.findArtworkImageIdForItem(context, contentSourceId, "audiobook", targetId)
                    ?.let { return buildMetadataImageUrl(serverUrl, it, token) }
                buildAudiobookCoverUrl(serverUrl, targetId, token)
            }
            "podcast-episode" -> {
                // Podcast covers live on the SHOW, not the episode. Look up the
                // owning show id from the catalog; fall back to null when the
                // episode isn't mirrored locally (rare — the JS payload's
                // artwork URL still has the show id baked in for that case).
                val showId = SamoCatalogDb.findContainerIdForTrack(
                    context,
                    contentSourceId,
                    containerType = "podcast",
                    trackId = targetId,
                )
                if (showId != null) buildPodcastShowCoverUrl(serverUrl, showId, token) else null
            }
            else -> null
        }
    }

    // -----------------------------------------------------------------------
    // Internals
    // -----------------------------------------------------------------------

    private fun buildFromKindAndTarget(
        context: Context,
        item: HashMap<String, Any?>,
        serverUrl: String,
        bearer: String,
        kind: String,
        targetId: String,
    ): RefreshResult {
        val mint = mintStreamToken(serverUrl, bearer)
        if (mint is MintResult.Failed) {
            return RefreshResult.MintFailed(mint.reason, item)
        }
        val token = (mint as MintResult.Success).token

        val streamUrl = buildStreamUrlForItem(item, serverUrl, kind, targetId, token)
            ?: run {
                // Couldn't build a stream URL for this kind — fall back to
                // patching the JS-supplied URL (if it's a Samo URL).
                return refreshExistingUrlsWithToken(item, token)
            }

        val refreshed = HashMap(item)
        refreshed["url"] = streamUrl

        // Cast URL: when the JS layer set a separate castUrl we leave it
        // alone; otherwise mirror the new stream URL to it so Chromecast also
        // benefits.
        val existingCast = item.optionalString("castUrl")
        if (existingCast != null && isSamoStreamUrl(existingCast)) {
            // Cast leg is the same stream — refresh by rebuilding from scratch.
            refreshed["castUrl"] = streamUrl
        }

        val contentSourceId = item.optionalString("contentSourceId").orEmpty()
        val artworkUrl =
            if (contentSourceId.isNotBlank()) {
                buildArtworkUrlForKind(context, serverUrl, contentSourceId, kind, targetId, token)
            } else {
                null
            }
        if (artworkUrl != null) {
            refreshed["artworkUrl"] = artworkUrl
        } else {
            // Catalog miss / unsupported kind. Keep the JS-supplied artwork
            // URL but freshen its token so it doesn't 401 in 30 min.
            item.optionalString("artworkUrl")?.let { existing ->
                if (isSamoStreamUrl(existing)) {
                    refreshed["artworkUrl"] = replaceStreamToken(existing, token)
                }
            }
        }

        return RefreshResult.Ready(refreshed)
    }

    /**
     * Build the stream URL for a queue item given its kind + target id. Returns
     * null for unsupported kinds (radio, etc.) so the caller can fall back.
     */
    private fun buildStreamUrlForItem(
        item: HashMap<String, Any?>,
        serverUrl: String,
        kind: String,
        targetId: String,
        token: String,
    ): String? =
        when (kind) {
            "music-track" -> buildMusicTrackStreamUrl(serverUrl, targetId, token)
            "audiobook" -> {
                // Audiobook items in the queue carry the per-file media id in
                // the playback id: `…:audiobook:<bookId>:file:<mediaFileId>`.
                // Parse it so the per-file URL stays accurate across the
                // whole-file-streaming path.
                val playbackId = item.optionalString("id").orEmpty()
                val mediaFileId = parseAudiobookMediaFileId(playbackId)
                // Forward the stream's book-global start as `progressSeconds`.
                //
                // `progressOffsetSeconds` is the book-time at which this stream
                // should open: the file's natural start for a plain whole-file
                // play, or the tapped/resumed book-second when JS overrides it
                // for a chapter seek. The server maps it to a file-local second
                // and, for VBR MP3, does a frame-accurate byte seek there
                // (M4B/AAC are served whole-file regardless — see
                // ServeMediaFileAtSeconds). A plain play resolves to file-local
                // ~0 and still streams the whole file, so this is safe for every
                // container and every queue position.
                //
                // This is the fix for the "chapter jumps land mid-sentence" bug:
                // JS built the URL with `progressSeconds`, but this native
                // re-mint USED TO drop it (hard-coded null), so the server never
                // saw the seek and ExoPlayer's coarse Xing seek took over.
                val bookSeconds = (item["progressOffsetSeconds"] as? Number)?.toDouble()
                buildAudiobookStreamUrl(
                    serverUrl,
                    targetId,
                    token,
                    mediaFileId = mediaFileId,
                    progressSeconds =
                        if (bookSeconds != null && bookSeconds > 0.0) bookSeconds else null,
                )
            }
            "podcast-episode" -> buildPodcastEpisodeStreamUrl(serverUrl, targetId, token)
            else -> null
        }

    private fun refreshExistingUrlsWithToken(
        item: HashMap<String, Any?>,
        token: String,
    ): RefreshResult {
        val url = item.optionalString("url") ?: return RefreshResult.NotApplicable(item)
        if (!isSamoStreamUrl(url)) {
            return RefreshResult.NotApplicable(item)
        }
        val refreshed = HashMap(item)
        refreshed["url"] = replaceStreamToken(url, token)
        item.optionalString("castUrl")?.let { castUrl ->
            if (isSamoStreamUrl(castUrl)) {
                refreshed["castUrl"] = replaceStreamToken(castUrl, token)
            }
        }
        item.optionalString("artworkUrl")?.let { artworkUrl ->
            if (isSamoStreamUrl(artworkUrl)) {
                refreshed["artworkUrl"] = replaceStreamToken(artworkUrl, token)
            }
        }
        return RefreshResult.Ready(refreshed)
    }

    /**
     * Build a complete `/api/v1<path>?…&stream_token=<token>` URL. Public to
     * the module so SamoCatalogConverters can mint cover URLs for endpoints
     * that don't have a dedicated builder (e.g. artist / playlist covers).
     */
    internal fun buildStreamUrl(
        serverUrl: String,
        path: String,
        token: String,
        extraQuery: Map<String, String> = emptyMap(),
    ): String {
        val base = serverUrl.trimEnd('/')
        val builder = StringBuilder("$base/api/v1$path")
        builder.append('?')
        for ((key, value) in extraQuery) {
            builder.append(encodeQueryComponent(key))
                .append('=')
                .append(encodeQueryComponent(value))
                .append('&')
        }
        builder.append("stream_token=").append(encodeQueryComponent(token))
        return builder.toString()
    }

    /**
     * Mirror of `encodeURIComponent`: encodes everything except
     * `A-Z a-z 0-9 - _ . ! ~ * ' ( )`. `URLEncoder.encode` is form-urlencoded
     * (spaces → +, ! / ' / ( ) / ~ / * escaped) so we patch those back to
     * keep IDs byte-for-byte identical to what the server's route matcher and
     * the JS builder produce.
     *
     * Visible (internal) so the JUnit suite in src/test can lock the byte-
     * equivalence against `encodeURIComponent` for every reserved character —
     * this is the only place URL encoding could quietly drift away from JS,
     * and a drift would surface as a silent 404 on the stream URL.
     */
    internal fun encodeSamoId(id: String): String =
        URLEncoder.encode(id, Charsets.UTF_8.name())
            .replace("+", "%20")
            .replace("%21", "!")
            .replace("%27", "'")
            .replace("%28", "(")
            .replace("%29", ")")
            .replace("%2A", "*")
            .replace("%7E", "~")

    /** Same shape as encodeSamoId; named for the call-site intent. */
    private fun encodeQueryComponent(value: String): String = encodeSamoId(value)

    /**
     * Pull the per-file id out of an audiobook playback id of the form
     * `<auth>:audiobook:<bookId>:file:<mediaFileId>`. Returns null for the
     * single-file form (`<auth>:audiobook:<bookId>`).
     */
    private fun parseAudiobookMediaFileId(playbackId: String): String? {
        val marker = ":file:"
        val idx = playbackId.lastIndexOf(marker)
        if (idx < 0) return null
        val rest = playbackId.substring(idx + marker.length)
        return rest.ifBlank { null }
    }

    private sealed class MintResult {
        data class Success(val token: String) : MintResult()
        data class Failed(val reason: MintFailureReason) : MintResult()
    }

    /**
     * Token resolution for the playback hot path. Serves from
     * [SamoStreamTokenCache] (tokens live ~30 min; cache refuses entries within
     * 5 min of expiry) so track starts and auto-advances don't pay an HTTP
     * roundtrip each. [forceFresh] is for the 401-recovery path — the cached
     * token is presumed to be the one the server just rejected, so it's
     * invalidated and a new one is minted unconditionally.
     */
    private fun mintStreamToken(
        serverUrl: String,
        bearer: String,
        forceFresh: Boolean = false,
    ): MintResult {
        if (forceFresh) {
            SamoStreamTokenCache.invalidate(serverUrl, bearer)
        } else {
            SamoStreamTokenCache.get(serverUrl, bearer)?.let { cached ->
                return MintResult.Success(cached)
            }
        }

        val endpoint = "${serverUrl.trimEnd('/')}/api/v1/auth/stream-token"
        val request =
            Request.Builder()
                .url(endpoint)
                .post(ByteArray(0).toRequestBody())
                .header("Authorization", "Bearer $bearer")
                .header("Accept", "application/json")
                .build()

        try {
            // retryOnConnectionFailure on the shared client re-dials a stale
            // pooled socket before this blocks on a dead connection.
            SamoHttp.control.newCall(request).execute().use { response ->
                val status = response.code
                val body = response.body?.string().orEmpty()

                if (status == 401 || status == 403) {
                    Log.w(TAG, "stream-token rejected: HTTP $status: $body")
                    SamoStreamTokenCache.invalidate(serverUrl, bearer)
                    return MintResult.Failed(MintFailureReason.Auth)
                }
                if (!response.isSuccessful) {
                    Log.w(TAG, "stream-token HTTP $status: $body")
                    return MintResult.Failed(MintFailureReason.Server)
                }

                val parsed = JSONObject(body)
                val token = parsed.optString("token")
                if (token.isNullOrBlank()) {
                    Log.w(TAG, "stream-token response missing token")
                    return MintResult.Failed(MintFailureReason.Server)
                }
                SamoStreamTokenCache.put(
                    serverUrl,
                    bearer,
                    token,
                    SamoStreamTokenCache.parseExpiresAtMs(parsed.optString("expiresAt")),
                )
                return MintResult.Success(token)
            }
        } catch (error: SocketTimeoutException) {
            return MintResult.Failed(MintFailureReason.Network)
        } catch (error: IOException) {
            return MintResult.Failed(MintFailureReason.Network)
        } catch (error: Exception) {
            Log.w(TAG, "stream-token unexpected failure", error)
            return MintResult.Failed(MintFailureReason.Server)
        }
    }

    private fun replaceStreamToken(url: String, token: String): String {
        val parsed = URL(url)
        val retained =
            parsed.query
                ?.split("&")
                ?.filter { part ->
                    part.isNotBlank() && !part.startsWith("stream_token=")
                }
                ?.joinToString("&")
                .orEmpty()

        val builder = StringBuilder()
        builder.append(parsed.protocol).append("://").append(parsed.authority).append(parsed.path)
        if (retained.isNotEmpty()) {
            builder.append('?').append(retained)
        }
        builder.append(if (builder.contains('?')) '&' else '?')
        builder.append("stream_token=").append(URLEncoder.encode(token, Charsets.UTF_8.name()))
        return builder.toString()
    }

    private fun HashMap<String, Any?>.optionalString(key: String): String? =
        this[key] as? String
}
