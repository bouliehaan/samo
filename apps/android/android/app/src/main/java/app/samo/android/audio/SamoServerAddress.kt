package app.samo.android.audio

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.util.Log
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorCompletionService
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Which of a server's addresses, home or remote, answers from where the phone
 * is now. Decided here and nowhere else: the phone changes networks in a pocket
 * with the screen off, when no JavaScript runs, and the screens follow along
 * when there are any ([SamoNetworkStatusModule]).
 */
internal object SamoServerAddress {
    private const val TAG = "SamoServerAddress"

    /** The address asked first gets this much longer when another has answered. */
    private const val PREFERRED_GRACE_MS = 800L

    /** How long to believe in an address that says nothing. Only a server that is
     *  nowhere takes this long, and a weak signal can need most of it: giving up
     *  sooner put the app offline on a connection that was merely slow. */
    private const val PROBE_MS = 8_000L
    private const val MIN_RECHECK_MS = 3_000L

    private val probes = Executors.newCachedThreadPool { Thread(it, "samo-address-probe") }
    private val changes = Executors.newSingleThreadExecutor { Thread(it, "samo-address") }
    private val client = SamoHttp.control.newBuilder()
        .connectTimeout(PROBE_MS, TimeUnit.MILLISECONDS)
        .readTimeout(PROBE_MS, TimeUnit.MILLISECONDS)
        .callTimeout(PROBE_MS, TimeUnit.MILLISECONDS)
        .build()

    private var checkedAt = 0L

    /** What was asked last: an answer says nothing of an address added since. */
    private var asked = emptyList<Set<String>>()
    @Volatile private var answered = false
    private val watching = AtomicBoolean()
    private val listeners = CopyOnWriteArraySet<(answered: Boolean) -> Unit>()

    /** True once an address has been chosen on the network the phone is on now. */
    @Volatile var isCurrent = false
        private set

    /** Follows the phone from network to network, for as long as the process lives. */
    fun watch(context: Context) {
        if (!watching.compareAndSet(false, true)) return
        val app = context.applicationContext
        SamoNetworkMonitor.onChange(app) {
            isCurrent = false
            changes.execute {
                val found = ask(app)
                SamoTracks.store(app).networkChanged()
                SamoDownloads.resume(app)
                tell(found)
            }
        }
    }

    /** [listener] runs on a background thread each time the addresses have been
     *  asked: because the phone changed networks, or because something found the
     *  server gone. */
    fun addListener(listener: (answered: Boolean) -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: (answered: Boolean) -> Unit) {
        listeners.remove(listener)
    }

    /** [recheck] from a thread that may not wait for it. */
    fun recheckLater(context: Context, done: (answered: Boolean) -> Unit) {
        val app = context.applicationContext
        changes.execute { done(recheck(app)) }
    }

    /**
     * Asks every address who is there and moves to the best one that answers.
     * False when none does. Blocking, for a few seconds at most. Callers who find
     * the server unreachable arrive in bunches, so one answer serves them all for
     * a moment.
     */
    fun recheck(context: Context): Boolean {
        val app = context.applicationContext
        val found = synchronized(this) {
            val justAsked = checkedAt != 0L && now() - checkedAt < MIN_RECHECK_MS
            if (justAsked && asked == addressesOf(app)) null else ask(app)
        } ?: return answered
        tell(found)
        return found
    }

    @Synchronized
    private fun ask(app: Context): Boolean {
        asked = addressesOf(app)
        answered = SamoAuthMirror.loadSamo(app).count { choose(app, it) } > 0
        checkedAt = now()
        return answered
    }

    private fun addressesOf(app: Context) = SamoAuthMirror.loadSamo(app).map { it.everyAddress.toSet() }

    private fun tell(found: Boolean) = listeners.forEach { it(found) }

    private fun now() = System.nanoTime() / 1_000_000

    private fun choose(app: Context, connection: SamoAuthMirror.Connection): Boolean {
        val ordered = order(connection.addresses.ifEmpty { listOf(connection.url) }, isOnCellular(app))
        val index = firstAnswering(ordered.map { url -> { answers(url, connection.serverId) } })
        if (index < 0) return false
        isCurrent = true
        if (ordered[index] != connection.url) {
            Log.i(TAG, "server is now reached at its ${if (ordered[index] == connection.addresses[0]) "home" else "remote"} address")
            SamoAuthMirror.moveTo(app, connection, ordered[index])
        }
        return true
    }

    /** [addresses] is home first. Home cannot be reached over cellular. */
    internal fun order(addresses: List<String>, onCellular: Boolean): List<String> =
        if (onCellular) addresses.reversed() else addresses

    /** Runs [checks] together. The earliest in the list that says yes wins, but
     *  is not waited for long once a later one has. -1 when none does, or none
     *  has within [limitMs]: looking a name up can outlast every timeout. */
    internal fun firstAnswering(
        checks: List<() -> Boolean>,
        graceMs: Long = PREFERRED_GRACE_MS,
        limitMs: Long = PROBE_MS + 500,
    ): Int {
        val running = ExecutorCompletionService<Pair<Int, Boolean>>(probes)
        checks.forEachIndexed { index, check ->
            running.submit { index to runCatching(check).getOrDefault(false) }
        }
        val open = checks.indices.toMutableSet()
        var best = -1
        var deadline = System.nanoTime() + limitMs * 1_000_000
        while (open.isNotEmpty() && (best < 0 || open.any { it < best })) {
            val done = running.poll(deadline - System.nanoTime(), TimeUnit.NANOSECONDS) ?: break
            val (index, yes) = done.get()
            open.remove(index)
            if (yes && (best < 0 || index < best)) {
                if (best < 0) deadline = minOf(deadline, System.nanoTime() + graceMs * 1_000_000)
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
