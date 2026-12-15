package io.uggs.orchestrator.ui.components

import org.junit.Assert.assertEquals
import org.junit.Test

/** Operator rule C1: a link that repairs itself is neutral; only what the operator can act on takes a colour. */
class LinkBannerToneTest {
    @Test fun reconnectingIsNeutralWithItsRetryAndDataAge() {
        assertEquals(StatusTone.Neutral, linkBannerTone(LinkBannerState.Reconnecting(1_764_424_920_000)))
        assertEquals(StatusTone.Neutral, linkBannerTone(LinkBannerState.Reconnecting(null)))
        assertEquals(StatusTone.Neutral, linkBannerTone(LinkBannerState.Offline))
    }

    @Test fun whatTheOperatorCanActOnKeepsItsTone() {
        assertEquals(StatusTone.Error, linkBannerTone(LinkBannerState.Unverified))
        assertEquals(StatusTone.Error, linkBannerTone(LinkBannerState.Revoked))
        assertEquals(StatusTone.Warning, linkBannerTone(LinkBannerState.ServiceDisabled))
    }
}
