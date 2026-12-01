package cc.zexa.dshtether.dshlocal

import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.DigestInputStream
import java.security.MessageDigest
import java.util.zip.GZIPInputStream

/**
 * 下载一个 gzip 压缩包,边下边解,解出来的内容写到指定文件;同时对下载到的原始字节算 SHA-512,
 * 和调用方给的值对不上就不留文件。本机 DSH 的可选组件(Office 文档转换引擎,npm 上的 .tgz)用它:
 * 解出来的 tar 交给 Rust 那头拆。
 *
 * 地址和校验值由 Rust 从安装包里的清单读出来传进来,这条命令不暴露给页面。
 * 来源可以给多个,按顺序试;内容是不是对的只认校验值,不认来源。
 */
object DshFetch {
  private const val UA = "dsh-tether-app"

  /** 下载进度(压缩包的字节数);页面轮询 [downloaded] / [total],下载线程写 */
  @Volatile var downloaded: Long = 0
  @Volatile var total: Long = 0

  /** 人点了「取消」;下载线程读到就停。每次 [fetch] 开头清掉 */
  @Volatile private var cancelled = false

  /** 被 [cancel] 停下时抛的那个错;消息就是 "cancelled",调用方据此和真的下载失败分开 */
  class Cancelled : Exception("cancelled")

  fun cancel() {
    cancelled = true
  }

  /**
   * 依次试 [urls],把解压后的内容写到 [dest]。[sha512] 是压缩包本身的 SHA-512(十六进制小写)。
   * 先写到 dest.part,下完、校验过才改名;任何一步不成都不留文件。
   */
  fun fetch(urls: List<String>, sha512: String, dest: String) {
    cancelled = false
    val out = File(dest)
    val part = File("$dest.part")
    out.parentFile?.mkdirs()
    out.delete()
    val errors = mutableListOf<String>()
    for (url in urls) {
      try {
        val got = fetchTo(url, part)
        if (!got.equals(sha512, ignoreCase = true)) throw IllegalStateException("checksum mismatch")
        if (!part.renameTo(out)) throw IllegalStateException("cannot rename ${part.name}")
        return
      } catch (e: Cancelled) {
        // 是人不要了,不是这个来源不行:不换下一个来源接着下
        part.delete()
        throw e
      } catch (e: Exception) {
        errors += "${URL(url).host}: ${e.message}"
        part.delete()
      }
    }
    throw IllegalStateException(errors.joinToString("; "))
  }

  /** 下一个来源,返回压缩包的 SHA-512(十六进制) */
  private fun fetchTo(url: String, file: File): String {
    downloaded = 0
    total = 0
    val conn = (URL(url).openConnection() as HttpURLConnection).apply {
      connectTimeout = 15_000
      readTimeout = 30_000
      setRequestProperty("User-Agent", UA)
      // 要的就是压缩包本身的字节:不让中间再套一层传输压缩,不然长度和校验值都对不上
      setRequestProperty("Accept-Encoding", "identity")
    }
    try {
      val code = conn.responseCode
      if (code !in 200..299) throw IllegalStateException("HTTP $code")
      total = conn.contentLengthLong.coerceAtLeast(0)
      val digest = MessageDigest.getInstance("SHA-512")
      // 计数和算校验值都在压缩包这一层;gzip 解出来的才往文件里写
      val raw = object : DigestInputStream(conn.inputStream, digest) {
        // 单字节那个读法也要数:gzip 的包尾是一个字节一个字节读的,漏了它总数会少几个字节,
        // 被下面「没下全」那条拦下(真机上是 48081769 / 48081773)
        override fun read(): Int {
          if (cancelled) throw Cancelled()
          val v = super.read()
          if (v >= 0) downloaded += 1
          return v
        }

        override fun read(b: ByteArray, off: Int, len: Int): Int {
          if (cancelled) throw Cancelled()
          val n = super.read(b, off, len)
          if (n > 0) downloaded += n
          return n
        }
      }
      raw.use { input ->
        // 解压那一层不能用 use 包:它一关会把底下这条流一起关掉,后面补读剩余字节就报 closed
        // (真机上两个来源都下到 98% 报 closed,就是这个)。底下这条流由外面这层 use 关
        val unzipped = GZIPInputStream(input, 64 * 1024)
        file.outputStream().use { out ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            val n = unzipped.read(buf)
            if (n < 0) break
            out.write(buf, 0, n)
          }
        }
        // gzip 读到自己的结尾就停,后面要是还有字节(正常没有)也得算进校验值
        val rest = ByteArray(8 * 1024)
        while (input.read(rest, 0, rest.size) >= 0) { /* 读完为止 */ }
      }
      if (total > 0 && downloaded != total) throw IllegalStateException("incomplete: $downloaded / $total bytes")
      return digest.digest().joinToString("") { "%02x".format(it) }
    } finally {
      conn.disconnect()
    }
  }
}
