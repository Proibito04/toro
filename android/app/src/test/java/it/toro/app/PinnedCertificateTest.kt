package it.toro.app

import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLException
import javax.net.ssl.X509TrustManager
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** A server with a private certificate: only the approved one is trusted, and only for its own host. */
class PinnedCertificateTest {
    private val ca = authority()
    private val server = HeldCertificate.Builder().commonName("toro").addSubjectAlternativeName("localhost").signedBy(ca).build()

    /** Same name as the real one, another key */
    private val impostorCa = authority()
    private val impostor =
        HeldCertificate.Builder().commonName("toro").addSubjectAlternativeName("localhost").signedBy(impostorCa).build()

    private fun authority() = HeldCertificate.Builder().commonName("Casa CA").certificateAuthority(0).build()

    private object PlatformTrustsNothing : X509TrustManager {
        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw CertificateException()
        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = throw CertificateException()
        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
    }

    private fun pinned(cert: HeldCertificate, host: String = "localhost") =
        ToroPinnedTrustManager(PlatformTrustsNothing) { host to ToroApi.sha256Fingerprint(cert.certificate.encoded) }

    private fun chain(vararg certs: HeldCertificate) = certs.map { it.certificate }.toTypedArray()

    private fun check(trust: ToroPinnedTrustManager, vararg certs: HeldCertificate, host: String = "localhost") =
        trust.checkServerTrusted(chain(*certs), "ECDHE_ECDSA", host)

    @Test
    fun acceptsWhatThePinnedAuthoritySigned() {
        assertEquals(2, check(pinned(ca), server, ca).size)
        // Renewed certificate, same authority
        val renewed = HeldCertificate.Builder().addSubjectAlternativeName("localhost").signedBy(ca).build()
        check(pinned(ca), renewed, ca)
        // A self-signed certificate is its own pin
        val alone = HeldCertificate.Builder().addSubjectAlternativeName("localhost").build()
        check(pinned(alone), alone)
    }

    @Test
    fun aPinnedCertificateAddedToAnotherChainProvesNothing() {
        assertThrows(CertificateException::class.java) { check(pinned(ca), impostor, ca) }
        assertThrows(CertificateException::class.java) { check(pinned(ca), impostor, impostorCa, ca) }
        assertThrows(CertificateException::class.java) { check(pinned(server), impostor, server) }
    }

    @Test
    fun thePinCountsOnlyForItsHostAndUntilItExpires() {
        assertThrows(CertificateException::class.java) { check(pinned(ca), server, ca, host = "elsewhere.test") }
        assertThrows(CertificateException::class.java) { check(pinned(ca, host = ""), server, ca, host = "") }
        // Without a host there is nothing to compare the pin with
        assertThrows(CertificateException::class.java) { pinned(ca).checkServerTrusted(chain(server, ca), "ECDHE_ECDSA") }

        val now = System.currentTimeMillis()
        val expired = HeldCertificate.Builder().addSubjectAlternativeName("localhost")
            .validityInterval(now - TimeUnit.DAYS.toMillis(9), now - TimeUnit.DAYS.toMillis(1))
        assertThrows(CertificateException::class.java) { check(pinned(ca), expired.signedBy(ca).build(), ca) }
        val alone = expired.signedBy(null).build()
        assertThrows(CertificateException::class.java) { check(pinned(alone), alone) }
        val pastAuthority = HeldCertificate.Builder().commonName("Expired CA").certificateAuthority(0)
            .validityInterval(now - TimeUnit.DAYS.toMillis(9), now - TimeUnit.DAYS.toMillis(1)).build()
        val current = HeldCertificate.Builder().addSubjectAlternativeName("localhost").signedBy(pastAuthority).build()
        assertThrows(CertificateException::class.java) { check(pinned(pastAuthority), current, pastAuthority) }
    }

    @Test
    fun aServerWithAnotherKeyGetsNoRequest() {
        assertEquals(200, call(server, ca, pin = ca))
        assertThrows(SSLException::class.java) { call(impostor, ca, pin = ca) }
        // Signed by the right authority for another name
        val other = HeldCertificate.Builder().addSubjectAlternativeName("nas.test").signedBy(ca).build()
        assertThrows(SSLException::class.java) { call(other, ca, pin = ca) }
    }

    /** A real handshake. Fails the test if a refused server sees a request. */
    private fun call(held: HeldCertificate, extra: HeldCertificate, pin: HeldCertificate): Int = MockWebServer().use { web ->
        web.useHttps(HandshakeCertificates.Builder().heldCertificate(held, extra.certificate).build().sslSocketFactory(), false)
        web.enqueue(MockResponse())
        val trust = pinned(pin)
        val tls = SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        val client = OkHttpClient.Builder().sslSocketFactory(tls.socketFactory, trust).build()
        try {
            client.newCall(Request.Builder().url(web.url("/health")).build()).execute().use { it.code }
        } catch (e: SSLException) {
            assertTrue(web.requestCount == 0)
            throw e
        }
    }
}
