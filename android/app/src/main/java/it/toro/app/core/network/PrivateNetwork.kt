package it.toro.app.core.network

import java.net.Inet4Address
import java.net.InetAddress
import okhttp3.Dns

/** Home network, VPN or this phone: an address that nobody reaches from the internet. */
internal val InetAddress.isPrivate: Boolean
    get() {
        if (isLoopbackAddress || isSiteLocalAddress || isLinkLocalAddress) return true
        val b = address
        return if (this is Inet4Address) {
            // 100.64.0.0/10, used by Tailscale and NordVPN Meshnet
            b[0].toInt() == 100 && (b[1].toInt() and 0xC0) == 0x40
        } else {
            // fc00::/7
            (b[0].toInt() and 0xFE) == 0xFC
        }
    }

/** Leaves out the public addresses of a name, so the connection can only go to a private one. */
internal class PrivateDns(private val names: Dns, private val refuse: () -> Nothing) : Dns {
    override fun lookup(hostname: String): List<InetAddress> =
        names.lookup(hostname).filter { it.isPrivate }.ifEmpty { refuse() }
}
