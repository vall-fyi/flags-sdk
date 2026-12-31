// vAll Flags client for Android and the JVM (Kotlin 1.9+, no dependencies, one file). package fyi.vall.flags
// Download: curl -o VallFlags.kt https://flags.vall.fyi/sdk/kotlin/VallFlags.kt
//
//   val flags = VallFlagsClient("vfc_…", context = mapOf("userId" to user.id, "plan" to "pro"))
//   flags.start()                                          // loads in the background; flags.onChange { … } to redraw
//   if (flags.bool("new-checkout")) { … }
//   flags.identify(mapOf("user" to mapOf("key" to "u_42"), "organization" to mapOf("plan" to "team")))  // sign-in, plan change
//
// The key is a public client key (project → Environments), the same as the browser client's: it only sees flags marked
// "Available to browsers", and the server evaluates them, so targeting rules and user lists never reach the device. Network
// calls run on the client's own background thread (never the main thread); getters read memory. `bootstrap` takes values
// your server already evaluated so the first screen doesn't wait. Changes are pushed (server-sent events) while the client
// runs; call refresh() when the app comes to the foreground. Experiments: values evaluated for a userId count as exposures
// on the server; track("signup") reports a goal.
package fyi.vall.flags

import java.io.BufferedReader
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.atomic.AtomicInteger

class VallFlagsClient(
    key: String,
    context: Map<String, Any?> = emptyMap(),
    url: String = "https://flags.vall.fyi",
    bootstrap: Map<String, Any?>? = null,
    private val stream: Boolean = true,
    private val executor: ExecutorService = Executors.newSingleThreadExecutor { r -> Thread(r, "vall-flags").apply { isDaemon = true } },
) {
    private val base = url.trimEnd('/') + "/client/v1/" + URLEncoder.encode(key, "UTF-8")
    @Volatile private var values: Map<String, Any?> = bootstrap ?: emptyMap()
    @Volatile private var ctx: Map<String, Any?> = context
    @Volatile private var closed = false
    private val seq = AtomicInteger()
    private val subs = CopyOnWriteArraySet<(Map<String, Any?>) -> Unit>()
    private var listener: Thread? = null

    private class Refused(message: String) : Exception(message)

    private fun post(path: String, body: Map<String, Any?>): Map<String, Any?> {
        val c = URL("$base/$path").openConnection() as HttpURLConnection
        try {
            c.requestMethod = "POST"
            c.connectTimeout = 10_000
            c.readTimeout = 10_000
            c.doOutput = true
            c.setRequestProperty("Content-Type", "text/plain")
            c.setRequestProperty("User-Agent", "vall-flags-kotlin/0.5.4")
            c.outputStream.use { it.write(Json.write(body).toByteArray()) }
            val s = c.responseCode
            if (s in 400..499 && s != 429) throw Refused("flags: $path returned $s")
            if (s !in 200..299) throw IllegalStateException("flags: $path returned $s")
            @Suppress("UNCHECKED_CAST")
            return Json.parse(c.inputStream.bufferedReader().readText()) as? Map<String, Any?> ?: emptyMap()
        } finally {
            c.disconnect()
        }
    }

    /** Loads values in the background and starts listening for changes. */
    fun start(): Future<*> {
        val f = refresh()
        if (stream && listener == null) listener = Thread(::listen, "vall-flags-stream").apply { isDaemon = true; start() }
        return f
    }

    /** Re-evaluates for the current context in the background. Failures keep the last values. */
    fun refresh(): Future<*> = executor.submit { load() }

    /** The same, on the calling thread (not the main thread on Android). */
    fun load() {
        val n = seq.incrementAndGet()
        try {
            @Suppress("UNCHECKED_CAST")
            val flags = post("evaluate", mapOf("context" to ctx))["flags"] as? Map<String, Any?> ?: return
            if (n != seq.get()) return // a newer load wins
            values = flags
            stale = false
            subs.forEach { it(flags) }
            sendGoals()
        } catch (e: Exception) {
            stale = true
            System.err.println("flags: keeping the last values: ${e.message}")
        }
    }

    // What changed while the stream was away isn't sent again, and a read can fail: then the next "ready" or "ping" (25 s) reads again.
    @Volatile private var stale = false

    // Server-sent events: "changed" → refresh. Reconnects after 5 s.
    private fun listen() {
        while (!closed) {
            try {
                val c = URL("$base/stream").openConnection() as HttpURLConnection
                c.setRequestProperty("Accept", "text/event-stream")
                c.readTimeout = 60_000
                BufferedReader(InputStreamReader(c.inputStream)).use { r ->
                    while (!closed) {
                        val l = r.readLine() ?: break
                        val e = l.replace(" ", "")
                        if (e == "event:changed" || (stale && (e == "event:ready" || e == "event:ping"))) refresh()
                    }
                }
                c.disconnect()
            } catch (_: Exception) { /* closed or unreachable: retry */ }
            stale = true
            try { Thread.sleep(5000) } catch (_: InterruptedException) { return }
        }
    }

    fun bool(key: String, fallback: Boolean = false): Boolean = values[key] as? Boolean ?: fallback
    fun string(key: String, fallback: String = ""): String = values[key] as? String ?: fallback
    fun number(key: String, fallback: Double = 0.0): Double = (values[key] as? Number)?.toDouble() ?: fallback
    /** The value as parsed JSON (Map, List, String, Long, Double, Boolean), or fallback. */
    fun json(key: String, fallback: Any? = null): Any? = values[key] ?: fallback
    fun all(): Map<String, Any?> = values

    /** New person or attributes (sign-in, plan change): re-evaluates in the background. */
    fun identify(next: Map<String, Any?>): Future<*> { ctx = next; return refresh() }

    /** Called (on the client's thread) with all values whenever they change. Returns a function that unsubscribes. */
    fun onChange(fn: (Map<String, Any?>) -> Unit): () -> Unit { subs.add(fn); return { subs.remove(fn) } }

    private fun userId(): Any? = ctx["userId"] ?: (ctx["user"] as? Map<*, *>)?.get("key")

    /** Early access features people can opt into, with `enrolled` for the context's userId. Blocking: call off the main thread. */
    @Suppress("UNCHECKED_CAST")
    fun earlyAccess(): List<Map<String, Any?>> = post("early-access", mapOf("userId" to userId()))["features"] as? List<Map<String, Any?>> ?: emptyList()

    /** Opt in (or out with false); the flag turns on for this userId within seconds. Blocking: call off the main thread. */
    @Suppress("UNCHECKED_CAST")
    fun enroll(flag: String, on: Boolean = true): List<Map<String, Any?>> {
        val r = post("early-access", mapOf("userId" to userId(), "flag" to flag, "enroll" to on))
        load()
        return r["features"] as? List<Map<String, Any?>> ?: emptyList()
    }

    /** A goal reached by the context's userId (e.g. "signup"), for experiments; value is optional (e.g. revenue). Sent in the background. */
    fun track(event: String, value: Double? = null): Future<*>? {
        val id = userId() ?: return null
        val uid = if (id is Double && id == Math.floor(id)) id.toLong().toString() else id.toString()
        val ev = mutableMapOf<String, Any?>("type" to "track", "event" to event, "userId" to uid)
        if (value != null && value.isFinite()) ev["value"] = value
        synchronized(goals) { if (goals.size < 1000) goals.add(ev) }
        return executor.submit { sendGoals() }
    }

    // Goals the server didn't take (no connection, a restart) wait here and go with the next one or the next read of the values.
    private val goals = ArrayDeque<Map<String, Any?>>()
    private fun sendGoals() {
        while (true) {
            val batch = synchronized(goals) { List(minOf(50, goals.size)) { goals.removeFirst() } }
            if (batch.isEmpty()) return
            try { post("events", mapOf("events" to batch)) } catch (_: Refused) {} catch (_: Exception) {
                synchronized(goals) { goals.addAll(0, batch) }
                stale = true
                return
            }
        }
    }

    fun close() {
        closed = true
        listener?.interrupt()
        executor.shutdown()
    }
}

/** A small JSON reader/writer (no dependencies): objects → Map, arrays → List, integers → Long, other numbers → Double. */
object Json {
    fun parse(s: String): Any? = P(s).run { ws(); val v = value(); ws(); require(i == s.length) { "bad JSON at $i" }; v }

    private class P(val s: String) {
        var i = 0
        fun ws() { while (i < s.length && s[i] in " \t\r\n") i++ }
        fun value(): Any? {
            ws()
            return when {
                s[i] == '{' -> { i++; val m = LinkedHashMap<String, Any?>(); ws(); if (s[i] == '}') { i++; return m }
                    while (true) { ws(); val k = str(); ws(); require(s[i++] == ':'); m[k] = value(); ws(); val d = s[i++]; if (d == '}') return m; require(d == ',') } ; m }
                s[i] == '[' -> { i++; val l = ArrayList<Any?>(); ws(); if (s[i] == ']') { i++; return l }
                    while (true) { l.add(value()); ws(); val d = s[i++]; if (d == ']') return l; require(d == ',') } ; l }
                s[i] == '"' -> str()
                s.startsWith("true", i) -> { i += 4; true }
                s.startsWith("false", i) -> { i += 5; false }
                s.startsWith("null", i) -> { i += 4; null }
                else -> { val st = i; while (i < s.length && s[i] in "+-0123456789.eE") i++
                    val n = s.substring(st, i); require(n.isNotEmpty()) { "bad JSON at $i" }
                    if (Regex("-?\\d{1,18}").matches(n)) n.toLong() else n.toDouble() }
            }
        }
        fun str(): String {
            require(s[i++] == '"')
            val b = StringBuilder()
            while (true) {
                val c = s[i++]
                if (c == '"') return b.toString()
                if (c != '\\') { b.append(c); continue }
                when (val e = s[i++]) {
                    'n' -> b.append('\n'); 't' -> b.append('\t'); 'r' -> b.append('\r'); 'b' -> b.append('\b'); 'f' -> b.append('\u000C')
                    'u' -> { b.append(s.substring(i, i + 4).toInt(16).toChar()); i += 4 }
                    else -> b.append(e)
                }
            }
        }
    }

    fun write(v: Any?): String = StringBuilder().also { w(it, v) }.toString()
    private fun w(b: StringBuilder, v: Any?) {
        when (v) {
            null -> b.append("null")
            is String -> { b.append('"'); for (c in v) when { c == '"' || c == '\\' -> b.append('\\').append(c); c < ' ' -> b.append(String.format("\\u%04x", c.code)); else -> b.append(c) }; b.append('"') }
            is Double -> b.append(if (v == Math.floor(v) && !v.isInfinite() && Math.abs(v) < 1e15) v.toLong().toString() else v.toString())
            is Float -> w(b, v.toDouble())
            is Number, is Boolean -> b.append(v.toString())
            is Map<*, *> -> { b.append('{'); var first = true; for ((k, x) in v) { if (!first) b.append(','); first = false; w(b, k.toString()); b.append(':'); w(b, x) }; b.append('}') }
            is Iterable<*> -> { b.append('['); var first = true; for (x in v) { if (!first) b.append(','); first = false; w(b, x) }; b.append(']') }
            else -> w(b, v.toString())
        }
    }
}
