package app.samo.android.audio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import kotlin.random.Random

class SamoTrackStoreTest {
    @get:Rule val folder = TemporaryFolder()

    private class FakeServer : SamoTrackStore.Upstream {
        val files = HashMap<String, ByteArray>()
        val opens = CopyOnWriteArrayList<Pair<String, Long>>()
        @Volatile var up = true
        @Volatile var sayHowLong = true
        /** Goes silent, the connection still open, after this many bytes in all. */
        @Volatile var hangAfter = Long.MAX_VALUE
        @Volatile private var sent = 0L
        @Volatile private var aborts = 0

        override fun abort() { aborts++ }

        override fun open(uri: String, position: Long): SamoTrackStore.Body {
            opens.add(uri to position)
            if (!up) throw IOException("no route")
            val bytes = files[uri] ?: throw SamoTrackStore.RefusedException(IOException("404"))
            val abortsAtOpen = aborts
            return object : SamoTrackStore.Body {
                var at = position.toInt()
                override val totalBytes = if (sayHowLong) bytes.size.toLong() else -1
                override fun read(buffer: ByteArray): Int {
                    while (sent >= hangAfter || !up) {
                        if (aborts != abortsAtOpen) throw IOException("aborted")
                        if (!up) throw IOException("reset")
                        Thread.sleep(2)
                    }
                    if (at >= bytes.size) return -1
                    val length = minOf(buffer.size, bytes.size - at)
                    bytes.copyInto(buffer, 0, at, at + length)
                    at += length
                    sent += length
                    return length
                }
                override fun close() = Unit
            }
        }
    }

    private val server = FakeServer()
    private var capacity = Long.MAX_VALUE
    private lateinit var store: SamoTrackStore

    private fun newStore() =
        SamoTrackStore(folder.root, server, { capacity }, listOf(5, 20))

    @Before fun setUp() { store = newStore() }

    private fun song(name: String, size: Int = 1_000_000): SamoTrackStore.Wanted {
        server.files["http://$name"] = Random(name.hashCode()).nextBytes(size)
        return SamoTrackStore.Wanted(name, "http://$name")
    }

    private fun SamoTrackStore.Reader.readFully(): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        val buffer = ByteArray(10_000)
        while (true) {
            val read = read(buffer, 0, buffer.size)
            if (read < 0) return out.toByteArray()
            out.write(buffer, 0, read)
        }
    }

    private fun waitFor(what: String, condition: () -> Boolean) {
        val until = System.currentTimeMillis() + 5_000
        while (!condition()) {
            if (System.currentTimeMillis() > until) throw AssertionError("timed out waiting for $what")
            Thread.sleep(5)
        }
    }

    private fun bytesOf(song: SamoTrackStore.Wanted) = server.files.getValue(song.uri)

    @Test fun `a song is read back exactly, over one connection`() {
        val a = song("a")
        store.setWanted(listOf(a))
        val reader = store.open(a.key, a.uri, 0)!!
        assertEquals(1_000_000L, reader.totalBytes)
        assertArrayEquals(bytesOf(a), reader.readFully())
        assertEquals(1, server.opens.size)
    }

    @Test fun `the songs after it are fetched without being played, in order`() {
        val songs = listOf(song("a"), song("b"), song("c"))
        store.setWanted(songs)
        waitFor("all three") { songs.all { store.completeFile(it.key) != null } }
        assertEquals(songs.map { it.uri }, server.opens.map { it.first })
    }

    @Test fun `songs already here play with the server gone, also after a restart`() {
        val songs = listOf(song("a"), song("b"))
        store.setWanted(songs)
        waitFor("both") { songs.all { store.completeFile(it.key) != null } }
        server.up = false
        assertArrayEquals(bytesOf(songs[1]), store.open("b", songs[1].uri, 0)!!.readFully())
        val restarted = newStore()
        assertArrayEquals(bytesOf(songs[0]), restarted.open("a", songs[0].uri, 0)!!.readFully())
    }

    @Test fun `a dropped connection picks up where it stopped`() {
        val a = song("a")
        server.hangAfter = 300_000
        store.setWanted(listOf(a))
        val reader = store.open(a.key, a.uri, 0)!!
        reader.read(ByteArray(10), 0, 10)
        waitFor("the hang") { store.completeFile("a") == null && server.opens.size == 1 }
        Thread.sleep(50)
        server.hangAfter = Long.MAX_VALUE
        server.up = false
        Thread.sleep(50)
        server.up = true
        val rest = reader.readFully()
        assertArrayEquals(bytesOf(a).copyOfRange(10, 1_000_000), rest)
        assertTrue("resumed, not restarted", server.opens.last().second >= 300_000)
    }

    @Test fun `a new network breaks the dead connection instead of waiting it out`() {
        val a = song("a")
        server.hangAfter = 300_000
        store.setWanted(listOf(a))
        waitFor("the hang") { server.opens.size == 1 }
        Thread.sleep(50)
        store.networkChanged()
        waitFor("a second connection") { server.opens.size == 2 }
        assertTrue(server.opens.last().second >= 300_000)
        server.hangAfter = Long.MAX_VALUE
        waitFor("the rest") { store.completeFile("a") != null }
    }

    @Test fun `a song opened with no server starts when there is one`() {
        val a = song("a")
        server.up = false
        val read = thread { store.open(a.key, a.uri, 0)!!.readFully() }
        waitFor("a few tries") { server.opens.size > 2 }
        Thread.sleep(100)
        assertTrue("${store.silentForMs()}", store.silentForMs() >= 100)
        server.up = true
        assertArrayEquals(bytesOf(a), read())
        waitFor("rest") { store.silentForMs() == 0L }
    }

    // A downloaded song that was slow to start used to be skipped as if the
    // link were to blame, because another one was being fetched over it.
    @Test fun `only a song whose bytes are missing waits for the server`() {
        val (a, b) = listOf(song("a"), song("b"))
        store.setWanted(listOf(a))
        waitFor("a") { store.completeFile("a") != null }
        server.up = false
        store.setWanted(listOf(a, b))
        assertFalse("nobody plays it", store.isAwaited("b"))
        val reader = store.open("a", a.uri, 0)!!
        assertFalse("all of it is here", store.isAwaited("a"))
        reader.close()
        val player = kotlin.concurrent.thread { runCatching { store.open("b", b.uri, 0)!!.readFully() } }
        waitFor("b to be missed") { store.isAwaited("b") }
        server.up = true
        player.join(5_000)
        assertFalse(store.isAwaited("b"))
    }

    @Test fun `a waiting reader lets go when the player stops loading`() {
        val a = song("a")
        server.up = false
        var error: Throwable? = null
        val loader = Thread { error = runCatching { store.open(a.key, a.uri, 0) }.exceptionOrNull() }
        loader.start()
        waitFor("the first try") { server.opens.isNotEmpty() }
        loader.interrupt()
        loader.join(2_000)
        assertTrue("$error", error is java.io.InterruptedIOException)
    }

    @Test fun `a reader keeps waiting while another song is arriving`() {
        // The player opens the next song early, behind the current one in line.
        val a = song("a", 2_000_000)
        val b = song("b")
        store.setWanted(listOf(a, b))
        val first = store.open(a.key, a.uri, 0)!!
        val second = store.open(b.key, b.uri, 0)!!
        assertArrayEquals(bytesOf(a), first.readFully())
        assertArrayEquals(bytesOf(b), second.readFully())
    }

    @Test fun `a seek is fetched first, then the part that was skipped`() {
        val a = song("a", 5_000_000)
        server.hangAfter = 100_000
        store.setWanted(listOf(a))
        waitFor("the start") { server.opens.size == 1 }
        Thread.sleep(50)
        val reader = thread { store.open(a.key, a.uri, 4_000_000)!!.readFully() }
        waitFor("a connection at the seek") { server.opens.any { it.second == 4_000_000L } }
        server.hangAfter = Long.MAX_VALUE
        assertArrayEquals(bytesOf(a).copyOfRange(4_000_000, 5_000_000), reader())
        waitFor("the whole song") { store.completeFile("a") != null }
        assertArrayEquals(bytesOf(a), store.completeFile("a")!!.readBytes())
    }

    /** Runs [block] on a thread; the returned function waits for its result. */
    private fun <T> thread(block: () -> T): () -> T {
        val future = java.util.concurrent.FutureTask(block)
        Thread(future).start()
        return { future.get(5, java.util.concurrent.TimeUnit.SECONDS) }
    }

    @Test fun `a song the server refuses fails at once and does not hold up the rest`() {
        val missing = SamoTrackStore.Wanted("gone", "http://gone")
        val b = song("b")
        store.setWanted(listOf(missing, b))
        waitFor("the next one") { store.completeFile("b") != null }
        val error = runCatching { store.open(missing.key, missing.uri, 0) }.exceptionOrNull()
        assertEquals("404", error?.message)
    }

    @Test fun `without a size or without room the song is left to the network`() {
        val a = song("a")
        server.sayHowLong = false
        assertNull(store.open(a.key, a.uri, 0))
        server.sayHowLong = true
        capacity = 500_000
        val b = song("b")
        assertNull(store.open(b.key, b.uri, 0))
    }

    @Test fun `the song played longest ago makes room`() {
        capacity = 2_500_000
        val a = song("a"); val b = song("b"); val c = song("c")
        for ((age, s) in listOf(3 to a, 2 to b)) {
            store.setWanted(listOf(s))
            waitFor(s.key) { store.completeFile(s.key) != null }
            store.completeFile(s.key)!!.setLastModified(System.currentTimeMillis() - age * 60_000)
        }
        store.setWanted(listOf(c))
        waitFor("c") { store.completeFile("c") != null }
        assertNull(store.completeFile("a"))
        assertNotNull(store.completeFile("b"))
    }

    @Test fun `on a paid link it stays a fixed way ahead of the player`() {
        val a = song("a", 5_000_000)
        store.setWanted(listOf(a), aheadLimitBytes = 1_000_000)
        val reader = store.open(a.key, a.uri, 0)!!
        Thread.sleep(150)
        assertNull(store.completeFile("a"))
        assertEquals(1, server.opens.size)
        assertArrayEquals(bytesOf(a), reader.readFully())
        assertTrue("${server.opens.size} connections", server.opens.size < 12)
    }

    @Test fun `downloads hold off only until the song has a lead`() {
        val a = song("a", 8_000_000)
        server.hangAfter = 1_000_000
        store.setWanted(listOf(a))
        store.open(a.key, a.uri, 0)!!
        assertTrue(store.needsLink())
        server.hangAfter = Long.MAX_VALUE
        waitFor("the lead") { !store.needsLink() }
        assertFalse(store.needsLink())
    }

    @Test fun `a reader is told when the room runs out halfway`() {
        val a = song("a", 5_000_000)
        server.hangAfter = 300_000
        val reader = store.open(a.key, a.uri, 0)!!
        val read = thread { runCatching { reader.readFully() }.exceptionOrNull() }
        waitFor("the start") { store.silentForMs() > 30 }
        capacity = 0
        store.networkChanged()
        val error = read()
        assertTrue("$error", error is IOException)
        assertNull(store.open(a.key, a.uri, 300_000))
    }

    @Test fun `ranges merge and report gaps`() {
        val ranges = ByteRanges()
        ranges.add(10, 20); ranges.add(30, 40); ranges.add(0, 5)
        assertEquals(5L, ranges.endOfRunAt(0))
        assertEquals(5L, ranges.endOfRunAt(5))
        assertEquals(20L, ranges.firstGap(12, 100))
        ranges.add(5, 10); ranges.add(18, 31)
        assertEquals(40L, ranges.endOfRunAt(0))
        assertTrue(ranges.covers(0, 40))
        assertNull(ranges.firstGap(3, 40))
    }
}
