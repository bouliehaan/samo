package app.samo.android.audio

import android.content.Context
import android.util.Log
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

class SamoCatalogSyncWorker(
    appContext: Context,
    workerParams: WorkerParameters,
) : CoroutineWorker(appContext, workerParams) {
    // On the IO pool: the sync blocks on the network and the database for as
    // long as it runs, and waits for any sync already running.
    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val source = inputData.getString(KEY_TRIGGER_SOURCE) ?: "periodic"
        try {
            val summary = SamoCatalogSync.runAll(applicationContext)
            if (summary == null) {
                Log.i(TAG, "catalog sync (source=$source) — no samo connections, skipping")
                return@withContext Result.success()
            }
            Log.i(
                TAG,
                "catalog sync (source=$source) ${summary.results.joinToString(" | ") {
                    "${it.sourceId} items=${it.items} tracks=${it.tracks} details=${it.details}" +
                        (if (it.errors.isNotEmpty()) " errors=${it.errors.joinToString("; ").take(300)}" else "")
                }}",
            )
            SamoDownloads.topUpPlaylists(applicationContext)
        } catch (error: Throwable) {
            // Don't retry: the periodic firing is the retry surface, and
            // unbounded backoff on a structural error just chews battery.
            Log.w(TAG, "catalog sync (source=$source) failed", error)
        }
        Result.success()
    }

    companion object {
        const val TAG = "SamoCatalogSyncWorker"
        const val KEY_TRIGGER_SOURCE = "trigger_source"
    }
}
