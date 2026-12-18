package app.samo.android.audio

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.util.Log

/** The network the phone is on: what it is like, and when it becomes another. */
internal object SamoNetworkMonitor {
    private const val TAG = "SamoNetwork"

    /**
     * [changed] runs when the phone is on a network, and on a different one than
     * before: straight away if it is on one now, then for as long as the process
     * lives. On the system's thread, so it must not wait for anything.
     *
     * The default network is the one the app's connections use, so it is the
     * only one whose comings and goings matter.
     */
    fun onChange(app: Context, changed: () -> Unit) {
        val callback = object : ConnectivityManager.NetworkCallback() {
            private var current: Network? = null

            override fun onAvailable(network: Network) {
                if (network == current) return
                current = network
                changed()
            }

            override fun onLost(network: Network) {
                current = null
            }
        }
        try {
            app.getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(callback)
        } catch (error: Exception) {
            Log.w(TAG, "cannot follow the network", error)
        }
    }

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
