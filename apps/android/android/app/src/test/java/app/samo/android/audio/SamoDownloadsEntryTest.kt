package app.samo.android.audio

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Locks the two things a queued download needs to survive a disconnect and a
 * sign-in: it names its server by the key the rest of the app files it under
 * (not by the token it was queued with), and a download parked for want of a
 * session stays parked across a restart instead of being pumped straight
 * back into a worker that can only park it again.
 */
class SamoDownloadsEntryTest {
    private fun entry(waitingForSignIn: Boolean = false) = SamoDownloads.Entry(
        id = "dl-1",
        trackId = "t1",
        title = "Track",
        sourceUrl = "http://192.168.1.20:8991/api/v1/music/tracks/t1/stream?stream_token=old",
        collection = SamoDownloads.Collection(
            id = "album-1",
            sourceId = "samo:srv-1",
            title = "Album",
            type = "album",
        ),
        status = SamoDownloads.Status.Queued,
        enqueuedAt = 1L,
        serverUrl = "http://192.168.1.20:8991",
        serverBearer = "revoked",
        waitingForSignIn = waitingForSignIn,
    )

    @Test
    fun `a finished file that lost its bytes is not a download`() {
        val file = java.io.File.createTempFile("samo", ".audio")
        try {
            // What a phone that lost power before its disk caught up keeps.
            assertFalse(SamoDownloads.holds(file, 4))
            file.writeBytes(byteArrayOf(1, 2, 3))
            assertFalse(SamoDownloads.holds(file, 4))
            file.writeBytes(byteArrayOf(1, 2, 3, 4))
            assertTrue(SamoDownloads.holds(file, 4))
            // A row that never knew its size.
            assertTrue(SamoDownloads.holds(file, null))
            file.delete()
            assertFalse(SamoDownloads.holds(file, null))
        } finally {
            file.delete()
        }
    }

    @Test
    fun `a changed row is saved as it is now`() {
        val queued = entry()
        assertEquals(queued.toJson().toString(), queued.saved)
        val done = queued.copy(status = SamoDownloads.Status.Completed, localUri = "file:///a")
        assertEquals(done.toJson().toString(), done.saved)
        assertTrue(done.saved != queued.saved)
        assertEquals(queued, entry())
    }

    @Test
    fun `a download names its server by connection key`() {
        val claim = entry().credentialClaim
        assertEquals("samo:srv-1", claim.connectionKey)
        assertEquals("http://192.168.1.20:8991", claim.serverUrl)
        assertEquals("revoked", claim.credential)
        assertEquals(entry().sourceUrl, claim.resourceUrl)
    }

    @Test
    fun `a parked download stays parked across a restart`() {
        val restored = SamoDownloads.Entry.fromJson(JSONObject(entry(waitingForSignIn = true).toJson().toString()))
        assertTrue(restored.waitingForSignIn)
    }

    @Test
    fun `a song found in the folder ends the wait for it`() {
        fun found(status: SamoDownloads.Status) = with(SamoDownloads) {
            entry().copy(status = status, totalBytes = 100L, errorMessage = "x", recoveryAttempts = 3)
                .foundAt("content://card/t1", now = 9L)
        }
        for (status in listOf(SamoDownloads.Status.Queued, SamoDownloads.Status.Failed)) {
            val row = found(status)!!
            assertEquals(SamoDownloads.Status.Completed, row.status)
            assertEquals("content://card/t1", row.localUri)
            assertEquals(100L, row.bytesDownloaded)
            assertEquals(null, row.errorMessage)
            assertEquals(0, row.recoveryAttempts)
        }
        // Its own transfer, or the user's word, stands.
        assertEquals(null, found(SamoDownloads.Status.Downloading))
        assertEquals(null, found(SamoDownloads.Status.Canceled))
    }

    @Test
    fun `rows written before parking existed are not parked`() {
        val json = entry().toJson()
        assertFalse(json.has("waitingForSignIn"))
        assertFalse(SamoDownloads.Entry.fromJson(json).waitingForSignIn)
    }

    @Test
    fun `a notification carries only the rows that moved`() {
        val still = entry().copy(id = "still", status = SamoDownloads.Status.Completed)
        val moving = entry().copy(id = "moving", status = SamoDownloads.Status.Downloading)
        val gone = entry().copy(id = "gone")
        val moved = moving.copy(bytesDownloaded = 1_000L)
        val added = entry().copy(id = "added")

        val change = SamoDownloads.diff(
            previous = listOf(still, moving, gone).associateBy { it.id },
            next = listOf(still, moved, added),
        )

        assertEquals(listOf(moved, added), change.upserts)
        assertEquals(listOf("gone"), change.removedIds)
    }

    @Test
    fun `a downloaded playlist is missing the songs it has no row for`() {
        val songs = listOf("have", "failed", "taken-out", "new", "new").map {
            SamoCatalogDb.Song(it, it, null)
        }
        val held = listOf(
            entry().copy(trackId = "have", status = SamoDownloads.Status.Completed),
            entry().copy(trackId = "failed", status = SamoDownloads.Status.Failed),
            entry().copy(trackId = "taken-out", removedByUser = true),
        )
        assertEquals(listOf("new"), SamoDownloads.missingSongs(held, songs).map { it.id })
    }

    @Test
    fun `a song taken out of a playlist stays out across a restart`() {
        val row = entry().copy(removedByUser = true, automatic = true)
        val restored = SamoDownloads.Entry.fromJson(JSONObject(row.toJson().toString()))
        assertTrue(restored.removedByUser)
        assertTrue(restored.automatic)
        assertFalse(entry().toJson().has("removedByUser"))
    }

    @Test
    fun `downloads filed under a server's old address move to its name`() {
        val done = SamoDownloads.Status.Completed
        fun row(id: String, source: String, track: String, status: SamoDownloads.Status) =
            entry().copy(id = id, trackId = track, status = status, collection = entry().collection.copy(sourceId = source))

        val old = row("old", "samo:http://192.168.1.20:8991", "t1", done)
        val twinOfDone = row("twin", "samo:http://192.168.1.20:8991", "t2", done)
        val alreadyDone = row("done", "samo:srv-1", "t2", done)
        val better = row("better", "samo:http://192.168.1.20:8991", "t3", done)
        val stillQueued = row("queued", "samo:srv-1", "t3", SamoDownloads.Status.Queued)
        val stranger = row("stranger", "samo:srv-9", "t1", done)

        val result = SamoDownloads.refiled(
            listOf(old, twinOfDone, alreadyDone, better, stillQueued, stranger),
        ) { if (it.collection.sourceId == "samo:srv-9") null else "samo:srv-1" }

        assertEquals(listOf("old", "better"), result.moved.map { it.id })
        assertTrue(result.moved.all { it.collection.sourceId == "samo:srv-1" })
        assertEquals(setOf("twin", "queued"), result.dropped.map { it.id }.toSet())
    }
}
