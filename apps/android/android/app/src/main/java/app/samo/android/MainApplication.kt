package app.samo.android

import android.app.Application
import android.content.res.Configuration

import app.samo.android.audio.SamoAudioPackage
import app.samo.android.ime.SamoImeControlPackage
import app.samo.android.tv.SamoTvPackage
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.ReactNativeHost
import com.facebook.react.ReactPackage
import com.facebook.react.ReactHost
import com.facebook.react.common.ReleaseLevel
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint
import com.facebook.react.defaults.DefaultReactNativeHost
import com.facebook.react.modules.network.CookieJarContainer
import com.facebook.react.modules.network.OkHttpClientFactory
import com.facebook.react.modules.network.OkHttpClientProvider

import expo.modules.ApplicationLifecycleDispatcher
import expo.modules.ExpoReactHostFactory
import java.util.concurrent.TimeUnit
import okhttp3.ConnectionPool
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Dispatcher
import okhttp3.HttpUrl
import okhttp3.OkHttpClient

class MainApplication : Application(), ReactApplication {

  /**
   * The autolinked packages plus Samo's own. Declared once and read by both
   * hosts below: SDK 57 removed `ReactNativeHostWrapper`, so the new-architecture
   * `reactHost` is now built from a package LIST rather than by wrapping the
   * legacy host, and the two would silently drift if each built its own.
   */
  private val reactPackages: List<ReactPackage>
    get() = PackageList(this).packages.apply {
      // Packages that cannot be autolinked yet can be added manually here, for example:
      // add(MyReactNativePackage())
      add(SamoAudioPackage())
      add(SamoImeControlPackage())
      add(SamoTvPackage())
    }

  override val reactNativeHost: ReactNativeHost =
      object : DefaultReactNativeHost(this) {
        override fun getPackages(): List<ReactPackage> = reactPackages

        override fun getJSMainModuleName(): String = ".expo/.virtual-metro-entry"

        override fun getUseDeveloperSupport(): Boolean = BuildConfig.DEBUG

        override val isNewArchEnabled: Boolean = BuildConfig.IS_NEW_ARCHITECTURE_ENABLED
      }

  override val reactHost: ReactHost by lazy {
    ExpoReactHostFactory.getDefaultReactHost(applicationContext, reactPackages)
  }

  override fun onCreate() {
    super.onCreate()
    // Before anything builds a client. (The Cast SDK is loaded off the main
    // thread when the app first asks for its state: SamoCastSessionManager.)
    OkHttpClientProvider.setOkHttpClientFactory(ReactHttpClient)
    DefaultNewArchitectureEntryPoint.releaseLevel = try {
      ReleaseLevel.valueOf(BuildConfig.REACT_NATIVE_RELEASE_LEVEL.uppercase())
    } catch (e: IllegalArgumentException) {
      ReleaseLevel.STABLE
    }
    loadReactNative(this)
    ApplicationLifecycleDispatcher.onApplicationCreate(this)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    ApplicationLifecycleDispatcher.onConfigurationChanged(this, newConfig)
  }
}

/**
 * The one client behind JS fetch, images and WebSocket. React Native's own
 * default has no connect timeout (an address that doesn't answer hangs for
 * minutes), keeps idle sockets for five minutes (on some home networks an idle
 * socket dies without a word after ~15 s, see SamoHttp), allows five calls per
 * server, opens a second disk cache on the same folder for every module that
 * asks, and sends every request through WebView's cookie store, which loads
 * WebView at startup. Samo signs requests with a bearer token and has no use
 * for cookies or an HTTP cache.
 */
private object ReactHttpClient : OkHttpClientFactory {
  private val shared: OkHttpClient by lazy {
    OkHttpClient.Builder()
      .connectTimeout(8, TimeUnit.SECONDS)
      // Reads stay open: the catalog event stream is one long response, and
      // every JS request carries its own deadline.
      .readTimeout(0, TimeUnit.MILLISECONDS)
      .writeTimeout(0, TimeUnit.MILLISECONDS)
      .connectionPool(ConnectionPool(8, 10, TimeUnit.SECONDS))
      .cookieJar(NoCookies)
      .build()
  }

  /** Shared sockets, but a queue per module, so covers never hold up an API call. */
  override fun createNewNetworkModuleClient(): OkHttpClient =
    shared.newBuilder().dispatcher(Dispatcher().apply { maxRequestsPerHost = 16 }).build()

  /** React Native and Expo install their cookie handler through this; it is never used. */
  private object NoCookies : CookieJarContainer {
    override fun setCookieJar(cookieJar: CookieJar) = Unit
    override fun removeCookieJar() = Unit
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = Unit
    override fun loadForRequest(url: HttpUrl): List<Cookie> = emptyList()
  }
}
