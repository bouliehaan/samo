package app.samo.android.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SamoServerAddressTest {
    private fun after(ms: Long, answer: Boolean): () -> Boolean = { Thread.sleep(ms); answer }

    @Test fun `home wins when both answer, even a little later`() {
        assertEquals(0, SamoServerAddress.firstAnswering(listOf(after(100, true), after(0, true)), graceMs = 1_000))
    }

    @Test fun `remote is taken without waiting out a dead home address`() {
        val started = System.currentTimeMillis()
        assertEquals(1, SamoServerAddress.firstAnswering(listOf(after(3_000, false), after(20, true)), graceMs = 100))
        assertTrue(System.currentTimeMillis() - started < 1_500)
    }

    @Test fun `a refused home address costs nothing`() {
        assertEquals(1, SamoServerAddress.firstAnswering(listOf({ throw java.io.IOException() }, after(50, true))))
    }

    @Test fun `nobody answers`() {
        assertEquals(-1, SamoServerAddress.firstAnswering(listOf(after(0, false), after(10, false))))
    }

    @Test fun `on cellular the remote address is asked first`() {
        val both = listOf("http://home", "https://remote")
        assertEquals(both, SamoServerAddress.order(both, onCellular = false))
        assertEquals(both.reversed(), SamoServerAddress.order(both, onCellular = true))
    }
}
