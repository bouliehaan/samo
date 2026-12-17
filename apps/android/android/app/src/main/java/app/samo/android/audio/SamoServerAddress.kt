package app.samo.android.audio

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import android.util.Log
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Which of a server's addresses, home or remote, answers from where the phone
 * is now. Decided here and not by the app's screens, because the phone changes
 * networks in a pocket with the screen off, when no JavaScript runs.
 */
internal object SamoServerAddress {
    private const val TAG = "SamoServerAddress"

    /** The address asked first gets this much longer when another has answered. */
    private const val PREFERRED_GRACE_MS = 800L
    private const val PROBE_MS = 3_000L
    private const val MIN_RECHECK_MS = 3_000L

    private val probes = Executors.newCachedThreadPool { Thread(it, "samo-address-probe") }
    private val changes = Executors.newSingleThreadExecutor { Thread(it, "samo-address") }
    private val client = SamoHttp.control.newBuilder()
        .connectTimeout(PROBE_MS, TimeUnit.MILLISECONDS)
        .readTimeout(PROBE_MS, TimeUnit.MILLISECONDS)
        .callTimeout(PROBE_MS, TimeUnit.MILLISECONDS)
        .build()

    private var checkedAt = 0L
    private var answered = false
    private var monitor: SamoNetworkMonitor? = null
    private val listeners = CopyOnWriteArraySet<() -> Unit>()

    /** True once an address has been chosen on the network the phone is on now. */
    @Volatile var isCurrent = false
        private set

    /** Follows the phone from network to network, for as long as the process lives. */
    @Synchronized
    fun watch(context: Context) {
        if (monitor != null) return
        val app = context.applicationContext
        monitor = SamoNetworkMonitor(app, Handler(Looper.getMainLooper())).also {
            it.addListener { networkChanged(app) }
            it.start()
        }
    }

    /** [listener] runs, on a background thread, after the phone has moved to
     *  another network and the address to use there has been settled. */
    fun addListener(listener: () -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }

    private fun networkChanged(app: Context) {
        isCurrent = false
        changes.execute {
            synchronized(this) { checkedAt = 0L }
            recheck(app)
            SamoTracks.store(app).networkChanged()
            SamoDownloads.resume(app)
            listeners.forEach { it() }
        }
    }

    /**
     * Asks every address who is there and moves to the best one that answers.
     * False when none does. Blocking, for a few seconds at most. Callers who find
     * the server unreachable arrive in bunches, so one answer serves them all for
     * a moment.
     */
    @Synchronized
    fun recheck(context: Context): Boolean {
        val now = System.nanoTime() / 1_000_000
        if (checkedAt != 0L && now - checkedAt < MIN_RECHECK_MS) return answered
        answered = false
        for (connection in SamoAuthMirror.loadSamo(context)) {
            val ordered = order(connection.addresses.ifEmpty { listOf(connection.url) }, isOnCellular(context))
            val index = firstAnswering(ordered.map { url -> { answers(url, connection.serverId) } })
            if (index < 0) continue
            answered = true
            isCurrent = true
            if (ordered[index] != connection.url) {
                Log.i(TAG, "server is now reached at its ${if (ordered[index] == connection.addresses[0]) "home" else "remote"} address")
                SamoAuthMirror.moveTo(context, connection, ordered[index])
            }
        }
        checkedAt = System.nanoTime() / 1_000_000
        return answered
    }

    /** [addresses] is home first. Home cannot be reached over cellular. */
    internal fun order(addresses: List<String>, onCellular: Boolean): List<String> =
        if (onCellular) addresses.reversed() else addresses

    /** Runs [checks] together. The earliest in the list that says yes wins, but
     *  is not waited for long once a later one has. -1 when none does. */
    internal fun firstAnswering(checks: List<() -> Boolean>, graceMs: Long = PREFERRED_GRACE_MS): Int {
        val running = ExecutorCompletionService<Pair<Int, Boolean>>(probes)
        checks.forEachIndexed { index, check ->
            running.submit { index to runCatching(check).getOrDefault(false) }
        }
        val open = checks.indices.toMutableSet()
        var best = -1
        var deadline = 0L
        while (open.isNotEmpty() && (best < 0 || open.any { it < best })) {
            val done = if (best < 0) {
                running.take()
            } else {
                running.poll(deadline - System.nanoTime(), TimeUnit.NANOSECONDS) ?: break
            }
            val (index, yes) = done.get()
            open.remove(index)
            if (yes && (best < 0 || index < best)) {
                if (best < 0) deadline = System.nanoTime() + graceMs * 1_000_000
                best = index
            }
        }
        return best
    }

    /** Nothing secret is sent until the machine there says it is our server: on
     *  someone else's Wi-Fi the home address can belong to anything. */
    private fun answers(url: String, serverId: String?): Boolean {
        val request = Request.Builder().url("${url.trimEnd('/')}/health").build()
        client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) return false
            val found = JSONObject(response.body?.string().orEmpty()).optString("serverId")
            return serverId.isNullOrBlank() || found.isBlank() || found == serverId
        }
    }

    private fun isOnCellular(context: Context): Boolean {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return false
        val active = manager.getNetworkCapabilities(manager.activeNetwork) ?: return false
        return active.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) &&
            !active.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }
}
