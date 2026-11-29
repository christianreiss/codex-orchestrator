package io.uggs.orchestrator.ui.components

import io.uggs.orchestrator.ui.theme.Contrast
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID

/**
 * Carried from 0.x `ChatAvatarsTest` (PLAN §2.7): the three avatar cases. Its three room-recipient and
 * recent-chat cases moved with their logic to `domain/RoomDeliveryTest` and `domain/InboxBuilderTest`.
 */
class AvatarsTest {
    @Test fun initialsAreTheShortestUniquePrefixUpToThreeLetters() {
        assertEquals(mapOf("1" to "L", "2" to "C"), memberInitials(mapOf("1" to "Liliana", "2" to "Claudia")))
        assertEquals(mapOf("1" to "Cla", "2" to "Cle", "3" to "T"), memberInitials(mapOf("1" to "Claudia", "2" to "Clemens", "3" to "Tanja")))
        assertEquals(mapOf("1" to "Al", "2" to "Ali"), memberInitials(mapOf("1" to "Al", "2" to "Alice")))
        assertEquals(mapOf("1" to "Ann", "2" to "Ann"), memberInitials(mapOf("1" to "Anna", "2" to "Anna")))
        assertEquals("R2", memberInitials(mapOf("1" to "(r2-d2)", "2" to "R5")).getValue("1"))
        assertEquals("?", memberInitials(mapOf("1" to "…")).getValue("1"))
    }

    @Test fun frozenInitialsKeepExistingMembersWhenSomeoneJoins() {
        val first = freezeInitials(emptyMap(), mapOf("1" to "Claudia", "2" to "Tanja"))
        assertEquals(mapOf("1" to "C", "2" to "T"), first)
        val joined = freezeInitials(first, mapOf("1" to "Claudia", "2" to "Tanja", "3" to "Clemens"))
        assertEquals("C", joined["1"])
        assertEquals("Cle", joined["3"])
        val left = freezeInitials(joined, mapOf("3" to "Clemens"))
        assertEquals(mapOf("3" to "Cle"), left)
    }

    @Test fun avatarColoursAreStableAndKeepWhiteInitialsAccessible() {
        val ids = (0 until 300).map { UUID.nameUUIDFromBytes("agent-$it".toByteArray()).toString() }
        ids.forEach { id ->
            assertEquals(avatarColorArgb(id), avatarColorArgb(id.uppercase()))
            assertTrue("contrast for $id", Contrast.ratio(avatarColorArgb(id), 0xFFFFFFFF.toInt()) >= 4.5)
        }
        assertTrue("hues spread", ids.map(::avatarColorArgb).toSet().size > 100)
        assertEquals(21.0, Contrast.ratio(0xFF000000.toInt(), 0xFFFFFFFF.toInt()), 0.01)
    }
}
