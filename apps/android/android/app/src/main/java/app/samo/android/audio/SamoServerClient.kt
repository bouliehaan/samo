package app.samo.android.audio

import android.util.Log
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Instant
import java.time.OffsetDateTime

/**
 * Minimal Samo HTTP client for the few endpoints the native audio engine needs
 * to hit while JS is suspended. Routes through the shared [SamoHttp.control]
 * OkHttpClient so a stale pooled socket is re-dialed transparently instead of
 * blocking on a dead connection until the read timeout fires.
 *
 * Only [patchPlayback] is implemented today. Add more endpoints here as the
 * Kotlin/JS boundary migration progresses (Phase 2 URL building, etc).
 */
internal object SamoServerClient {
    private const val TAG = "SamoServerClient"
    private val JSON = "application/json; charset=utf-8".toMediaType()

    enum class PatchFailure {
        Network,
        Auth,
        Server,

        /** The server will never take this write (the item is gone, the body is
         *  wrong): sending it again changes nothing. */
        Rejected,
    }

    sealed class PatchResult {
        data object Success : PatchResult()
        data class Failed(val reason: PatchFailure) : PatchResult()
    }

    data class PlaybackPatch(
        val progressSeconds: Long? = null,
        val completed: Boolean? = null,
        val touchLastPlayedAt: Boolean = false,
        val touchLastPositionAt: Boolean = false,
        val incrementPlayCount: Boolean = false,
        /** When the position was taken, for a write sent later than that: the
         *  server stores this instead of the time it arrives. */
        val lastPositionAtMs: Long? = null,
        val lastPlayedAtMs: Long? = null,
    ) {
        fun toJson(): JSONObject {
            val json = JSONObject()
            progressSeconds?.let { json.put("progressSeconds", it) }
            completed?.let { json.put("completed", it) }
            if (touchLastPlayedAt) json.put("touchLastPlayedAt", true)
            if (touchLastPositionAt) json.put("touchLastPositionAt", true)
            if (incrementPlayCount) json.put("incrementPlayCount", true)
            lastPositionAtMs?.let { json.put("lastPositionAt", Instant.ofEpochMilli(it).toString()) }
            lastPlayedAtMs?.let { json.put("lastPlayedAt", Instant.ofEpochMilli(it).toString()) }
            return json
        }
    }

    /**
     * PATCH /api/v1/playback/{kind}/{targetId}. [kind] is the Samo playback
     * target kind ("music-track", "music-playlist", "audiobook",
     * "podcast-episode"). Caller controls retry semantics.
     */
    fun patchPlayback(
        serverUrl: String,
        bearer: String,
        kind: String,
        targetId: String,
        body: PlaybackPatch,
    ): PatchResult {
        val endpoint = "${serverUrl.trimEnd('/')}/api/v1/playback/$kind/$targetId"
        val request =
            Request.Builder()
                .url(endpoint)
                .patch(body.toJson().toString().toRequestBody(JSON))
                .header("Authorization", "Bearer $bearer")
                .header("Accept", "application/json")
                .build()

        return try {
            // retryOnConnectionFailure on the shared client re-dials a stale
            // pooled socket before this ever blocks on a dead connection.
            SamoHttp.control.newCall(request).execute().use { response ->
                when {
                    response.isSuccessful -> PatchResult.Success
                    response.code == 401 || response.code == 403 -> {
                        Log.w(TAG, "$endpoint rejected: HTTP ${response.code}")
                        PatchResult.Failed(PatchFailure.Auth)
                    }
                    response.code == 408 || response.code == 429 ->
                        PatchResult.Failed(PatchFailure.Network)
                    response.code in 400..499 -> {
                        Log.w(TAG, "$endpoint HTTP ${response.code}; not sent again")
                        PatchResult.Failed(PatchFailure.Rejected)
                    }
                    else -> {
                        Log.w(TAG, "$endpoint HTTP ${response.code}")
                        PatchResult.Failed(PatchFailure.Server)
                    }
                }
            }
        } catch (_: SocketTimeoutException) {
            PatchResult.Failed(PatchFailure.Network)
        } catch (_: IOException) {
            PatchResult.Failed(PatchFailure.Network)
        } catch (error: Exception) {
            Log.w(TAG, "playback PATCH unexpected failure", error)
            PatchResult.Failed(PatchFailure.Server)
        }
    }

    /**
     * When the server last took a position for [targetId] (its
     * `lastPositionAt`), or null when it has none or cannot say.
     */
    fun playbackPositionAtMs(
        serverUrl: String,
        bearer: String,
        kind: String,
        targetId: String,
    ): Long? {
        val request =
            Request.Builder()
                .url("${serverUrl.trimEnd('/')}/api/v1/playback/$kind/$targetId")
                .get()
                .header("Authorization", "Bearer $bearer")
                .header("Accept", "application/json")
                .build()
        return try {
            SamoHttp.control.newCall(request).execute().use { response ->
                if (!response.isSuccessful) return null
                val at = JSONObject(response.body?.string().orEmpty()).optString("lastPositionAt")
                if (at.isBlank()) null else OffsetDateTime.parse(at).toInstant().toEpochMilli()
            }
        } catch (_: Exception) {
            null
        }
    }
}
