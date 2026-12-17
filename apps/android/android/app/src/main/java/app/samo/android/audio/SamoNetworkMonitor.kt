package app.samo.android.audio

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.util.Log
import java.util.concurrent.CopyOnWriteArraySet

/**
 * Tracks whether the device has a usable network. The playback engine asks two
 * things of this:
 *
 *   1. "Is the network up right now?" — so the recovery layer can choose
 *      between an immediate retry and entering [PlaybackState.WAITING_FOR_NETWORK]
 *      without burning attempts on a dead radio.
 *   2. "Tell me when the phone is on a different network": so a player waiting
 *      for one resumes at once, and connections left on the old one are dropped
 *      instead of timed out.
 *
 * Listeners fire on the main thread (the supplied [mainHandler]), so playback
 * state mutations from them are safe to do inline.
 */
internal class SamoNetworkMonitor(
    private val context: Context,
    private val mainHandler: Handler,
) {
    fun interface Listener {
        /** The phone is on a network, and on a different one than before. */
        fun onNetworkChanged()
    }

    private val connectivityManager: ConnectivityManager? =
        context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager

    private val listeners = CopyOnWriteArraySet<Listener>()

    private val callback = object : ConnectivityManager.NetworkCallback() {
        private var current: Network? = null

        override fun onAvailable(network: Network) {
            if (network == current) return
            current = network
            mainHandler.post {
                listeners.forEach { listener ->
                    try {
                        listener.onNetworkChanged()
                    } catch (error: Exception) {
                        Log.w(TAG, "network listener threw", error)
                    }
                }
            }
        }

        override fun onLost(network: Network) {
            current = null
        }
    }

    private var registered = false

    fun start() {
        val manager = connectivityManager ?: return
        if (registered) return
        registered = true
        // The default network is the one the app's connections use, so it is the
        // only one whose comings and goings matter here.
        try {
            manager.registerDefaultNetworkCallback(callback)
        } catch (error: Exception) {
            registered = false
            Log.w(TAG, "failed to register network callback", error)
        }
    }

    fun stop() {
        val manager = connectivityManager ?: return
        if (!registered) return
        registered = false
        try {
            manager.unregisterNetworkCallback(callback)
        } catch (_: Exception) {
            // Already unregistered, or never registered cleanly. Best effort.
        }
    }

    fun isOnline(): Boolean = isOnline(context)

    fun addListener(listener: Listener) {
        listeners.add(listener)
    }

    fun removeListener(listener: Listener) {
        listeners.remove(listener)
    }

    companion object {
        private const val TAG = "SamoNetwork"

        private fun capabilities(context: Context): NetworkCapabilities? =
            context.getSystemService(ConnectivityManager::class.java)?.let { manager ->
                manager.getNetworkCapabilities(manager.activeNetwork)
            }

        /**
         * True when the phone is on a network at all. Not whether the internet is
         * behind it: the server may be in the house, and that works without.
         */
        fun isOnline(context: Context): Boolean =
            capabilities(context)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true

        fun isMetered(context: Context): Boolean =
            capabilities(context)?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true
    }
}
