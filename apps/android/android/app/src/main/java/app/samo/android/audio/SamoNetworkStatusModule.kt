package app.samo.android.audio

import android.net.ConnectivityManager
import android.net.Network
import android.util.Log
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule

/**
 * Tells the screens whether the phone is on a network, and where the server is
 * reached from there. Both are settled natively ([SamoServerAddress]); JS only
 * follows.
 */
class SamoNetworkStatusModule(
    private val reactContext: ReactApplicationContext,
) : ReactContextBaseJavaModule(reactContext) {
    override fun getName(): String = NAME

    private val manager = reactContext.getSystemService(ConnectivityManager::class.java)
    private var lastOnline: Boolean? = null

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = emitOnline(true)

        override fun onLost(network: Network) = emitOnline(false)
    }

    private val addressListener: (Boolean) -> Unit = { answered ->
        emit(ADDRESS_EVENT, describe(answered))
    }

    init {
        SamoServerAddress.watch(reactContext)
        SamoServerAddress.addListener(addressListener)
        try {
            manager.registerDefaultNetworkCallback(networkCallback)
        } catch (error: Exception) {
            Log.w(NAME, "cannot follow the network", error)
        }
    }

    override fun invalidate() {
        SamoServerAddress.removeListener(addressListener)
        runCatching { manager.unregisterNetworkCallback(networkCallback) }
        super.invalidate()
    }

    /** The events only report changes; this is the state they start from. */
    @ReactMethod
    fun isOnline(promise: Promise) {
        promise.resolve(SamoNetworkMonitor.isOnline(reactContext))
    }

    /** Looks for the server again. Takes a few seconds when it is nowhere. */
    @ReactMethod
    fun findServer(promise: Promise) {
        SamoServerAddress.recheckLater(reactContext) { answered -> promise.resolve(describe(answered)) }
    }

    private fun describe(answered: Boolean): WritableMap {
        val connection = SamoAuthMirror.loadSamo(reactContext).firstOrNull()
        return Arguments.createMap().apply {
            putBoolean("answered", answered)
            putString("connectionKey", connection?.key)
            putString("url", connection?.url)
        }
    }

    @Synchronized
    private fun emitOnline(online: Boolean) {
        if (online == lastOnline) return
        lastOnline = online
        emit(ONLINE_EVENT, Arguments.createMap().apply { putBoolean("online", online) })
    }

    private fun emit(event: String, body: WritableMap) {
        if (!reactContext.hasActiveReactInstance()) return
        reactContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(event, body)
    }

    companion object {
        private const val NAME = "SamoNetworkStatus"
        private const val ONLINE_EVENT = "SamoNetworkOnline"
        private const val ADDRESS_EVENT = "SamoServerAddress"
    }
}
