package app.samo.android.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A playing song is written when it starts, pauses and ends, and otherwise
 * rarely: a write every 20 s kept the phone's radio awake for as long as music
 * played. Books and episodes resume from the written position, so they keep it.
 */
class SamoProgressWriteIntervalTest {
    @Test
    fun `a song is written rarely, but inside the hour the server keeps a play open`() {
        val song = progressWriteIntervalMs("music-track")
        assertTrue(song >= 5 * 60_000L)
        assertTrue(song < 60 * 60_000L)
    }

    @Test
    fun `a book or an episode is written every 20 seconds`() {
        assertEquals(20_000L, progressWriteIntervalMs("audiobook"))
        assertEquals(20_000L, progressWriteIntervalMs("podcast-episode"))
    }
}
