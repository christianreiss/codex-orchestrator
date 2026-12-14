package io.uggs.orchestrator.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Carried from 0.x `ChatAvatarsTest`: the initials cases (the hashed avatar colour is gone: one avatar rule). Its three room-recipient and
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
}
