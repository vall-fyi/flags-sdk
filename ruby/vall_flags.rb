# vAll Flags SDK for Ruby: local evaluation from a cached ruleset, standard library only (Ruby 3.0+).
# Download: curl -o vall_flags.rb https://flags.vall.fyi/sdk/flags.rb
#
#   require_relative "vall_flags"
#   flags = VallFlags::Client.new(key: ENV["VALL_FLAGS_API_KEY"], project: "shop", env: "prod")
#   flags.bool("new-checkout", { "userId" => "u_42", "plan" => "pro" })
#   flags.bool("new-checkout", { "user" => { "key" => "u_42" }, "organization" => { "plan" => "team" } })  # multi-context
#
# The ruleset is downloaded once, refreshed on push (server-sent events) and every 30 s (ETag). Checks never make a network
# call; context attributes never leave your process (experiments send userIds and values, summaries send counts). If Flags
# is unreachable the last ruleset keeps serving. Same evaluation as the JS, Go and Python SDKs (shared test vectors).
require "json"
require "net/http"
require "uri"
require "logger"

module VallFlags
  VERSION = "0.5.4"
  LOG = Logger.new($stderr, progname: "vall_flags")

  module_function

  # Stable bucket 0-99 for a flag key and an id (FNV-1a, 32 bit, over UTF-16 code units like JavaScript).
  def bucket(key, id)
    h = 0x811c9dc5
    "#{key}:#{id}".encode("UTF-16LE", invalid: :replace, undef: :replace).unpack("v*").each do |c|
      h ^= c
      h = (h * 0x01000193) & 0xffffffff
    end
    h % 100
  end

  # An attribute as the string conditions compare: strings as they are, booleans "true"/"false", numbers as JavaScript writes
  # them (18, 1.5, 1e-7). Anything else (arrays, hashes, nil) isn't a scalar: nil, and it never matches.
  def str(v)
    case v
    when String then v
    when Symbol then v.to_s
    when true then "true"
    when false then "false"
    when Integer then v.abs < 2**53 ? v.to_s : jsnum(v.to_f)
    when Float then v.finite? ? jsnum(v) : nil
    end
  end

  # A float written as JavaScript writes numbers, from Ruby's shortest round-trip digits.
  def jsnum(x)
    return "0" if x.zero?
    m, e = x.abs.to_s.split("e")
    i, f = m.split(".")
    all = i + (f || "")
    d = all.sub(/\A0+/, "")
    n = i.length + e.to_i - (all.length - d.length) # value = 0.d * 10**n
    d = d.sub(/0+\z/, "")
    k, sign = d.length, x.negative? ? "-" : ""
    if k <= n && n <= 21 then sign + d + "0" * (n - k)
    elsif n.positive? && n <= 21 then "#{sign}#{d[0, n]}.#{d[n..]}"
    elsif n > -6 && n <= 0 then "#{sign}0.#{"0" * -n}#{d}"
    else "#{sign}#{d[0]}#{k > 1 ? ".#{d[1..]}" : ""}e#{n - 1 < 0 ? "-" : "+"}#{(n - 1).abs}"
    end
  end

  # Numbers in gt/lt: ASCII decimal, optional sign, fraction and exponent, spaces around. No underscores, hex, Infinity or blank.
  NUM = /\A[ \t\n\r]*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?[ \t\n\r]*\z/

  def num(s)
    s.is_a?(String) && NUM.match?(s) ? s.to_f : nil
  end

  SEM = /\Av?(\d{1,9})(?:\.(\d{1,9}))?(?:\.(\d{1,9}))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\z/
  TIME = /\A(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})?)?\z/

  # Semantic version "1.2.3", "v1.2", "1.2.3-beta.1" (build metadata ignored) -> [major, minor, patch, pre] or nil.
  def semver(s)
    m = SEM.match(s.strip) or return nil
    [m[1].to_i, (m[2] || 0).to_i, (m[3] || 0).to_i, m[4] ? m[4].split(".", -1) : []]
  end

  # -1, 0 or 1 by semver precedence (a prerelease sorts before its release).
  def semver_cmp(a, b)
    3.times { |i| return a[i] < b[i] ? -1 : 1 if a[i] != b[i] }
    x, y = a[3], b[3]
    return x.length == y.length ? 0 : (x.empty? ? 1 : -1) if x.empty? || y.empty?
    [x.length, y.length].min.times do |i|
      p, q = x[i].match?(/\A\d+\z/), y[i].match?(/\A\d+\z/)
      if p && q
        return x[i].to_i < y[i].to_i ? -1 : 1 if x[i].to_i != y[i].to_i
      elsif p != q
        return p ? -1 : 1
      elsif x[i] != y[i]
        return x[i] < y[i] ? -1 : 1
      end
    end
    x.length == y.length ? 0 : (x.length < y.length ? -1 : 1)
  end

  def days(y, m, d)
    y -= 1 if m <= 2
    era = y.div(400)
    yoe = y - era * 400
    doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468
  end

  def month_days(y, m)
    return (y % 4).zero? && (!(y % 100).zero? || (y % 400).zero?) ? 29 : 28 if m == 2
    [4, 6, 9, 11].include?(m) ? 30 : 31
  end

  # A time (every field real: 2027-02-29 or +00:99 is nil, never rolled over): epoch milliseconds (digits) or ISO "2026-12-24", "2026-12-24T09:00", "...:30.5Z", "...+01:00" (no zone = UTC) -> ms or nil.
  def when_ms(s)
    s = s.strip
    return s.to_i if s.match?(/\A\d{1,15}\z/)
    m = TIME.match(s) or return nil
    y, mo, d = m[1].to_i, m[2].to_i, m[3].to_i
    h, mi, se = (m[4] || 0).to_i, (m[5] || 0).to_i, (m[6] || 0).to_i
    return nil if y < 1000 || mo < 1 || mo > 12 || d < 1 || d > month_days(y, mo) || h > 23 || mi > 59 || se > 59
    return nil if m[8] && m[8] != "Z" && (m[8][1, 2].to_i > 18 || m[8][4, 2].to_i > 59)
    ms = m[7] ? "#{m[7]}00"[0, 3].to_i : 0
    off = 0
    off = (m[8][1, 2].to_i * 60 + m[8][4, 2].to_i) * 60_000 * (m[8][0] == "-" ? -1 : 1) if m[8] && m[8] != "Z"
    (days(y, mo, 1) + d - 1) * 86_400_000 + h * 3_600_000 + mi * 60_000 + se * 1000 + ms - off
  end

  RX = {}
  RX_LOCK = Mutex.new
  # Ruby's ^ and $ are line anchors; in JavaScript they are the start and end of the text: \A and \z outside a class.
  def anchors(p)
    out, cls, i = +"", false, 0
    while i < p.length
      c = p[i]
      if c == "\\"
        out << p[i, 2]
        i += 2
        next
      end
      cls = true if c == "["
      cls = false if c == "]"
      out << (cls ? c : { "^" => "\\A", "$" => "\\z" }.fetch(c, c))
      i += 1
    end
    out
  end

  # Patterns are checked by the server (no lookaround or backreferences).
  def rx(p)
    RX_LOCK.synchronize do
      return RX[p] if RX.key?(p)
      RX.clear if RX.size > 500
      RX[p] = (Regexp.new(anchors(p)) rescue nil)
    end
  end

  def sv(a, v, &f)
    x, y = semver(a), (v.empty? ? nil : semver(v[0]))
    !x.nil? && !y.nil? && f.call(semver_cmp(x, y))
  end

  def tm(a, v, &f)
    x, y = when_ms(a), (v.empty? ? nil : when_ms(v[0]))
    !x.nil? && !y.nil? && f.call(x - y)
  end

  OPS = {
    "in" => ->(a, v) { v.include?(a) },
    "has_any" => ->(a, v) { v.include?(a) },
    "not_in" => ->(a, v) { !v.include?(a) },
    "contains" => ->(a, v) { v.any? { |x| a.include?(x) } },
    "starts_with" => ->(a, v) { v.any? { |x| a.start_with?(x) } },
    "ends_with" => ->(a, v) { v.any? { |x| a.end_with?(x) } },
    "gt" => ->(a, v) { x, y = num(a), (v.empty? ? nil : num(v[0])); !x.nil? && !y.nil? && x > y },
    "lt" => ->(a, v) { x, y = num(a), (v.empty? ? nil : num(v[0])); !x.nil? && !y.nil? && x < y },
    "matches" => ->(a, v) { v.any? { |x| (r = rx(x)) && r.match?(a) } },
    "semver_eq" => ->(a, v) { x = semver(a); !x.nil? && v.any? { |y| (z = semver(y)) && semver_cmp(x, z).zero? } },
    "semver_gt" => ->(a, v) { sv(a, v) { |d| d.positive? } },
    "semver_lt" => ->(a, v) { sv(a, v) { |d| d.negative? } },
    "before" => ->(a, v) { tm(a, v) { |d| d.negative? } },
    "after" => ->(a, v) { tm(a, v) { |d| d.positive? } }
  }.freeze

  def match(c, ctx)
    x = ctx[c["attr"]]
    # a list attribute (roles, tags): one item among the values
    return x.any? { |e| (a = str(e)) && (c["values"] || []).include?(a) } if c["op"] == "has_any" && x.is_a?(Array)
    a = str(x)
    op = OPS[c["op"]]
    !a.nil? && !op.nil? && op.call(a, c["values"] || [])
  end

  def present?(id)
    s = str(id)
    !s.nil? && s != ""
  end

  # Weighted split [{value, weight}] (whole percents, sum 100) -> index by the bucket of ctx[by]; a missing id gets the first.
  def pick(split, key, ctx, by)
    id = ctx[by.nil? || by.empty? ? "userId" : by]
    return 0 unless present?(id)
    b, n = bucket(key, str(id)), 0
    split.each_with_index { |v, i| return i if b < (n += v["weight"]) }
    split.length - 1
  end

  # Prerequisite values compare like JavaScript's ===: true is not 1.
  def scalar_eq(a, b)
    return a == b if [true, false].include?(a) || [true, false].include?(b)
    return a == b if a.is_a?(Numeric) && b.is_a?(Numeric)
    a.is_a?(String) && b.is_a?(String) && a == b
  end

  def blank(s)
    s.nil? || s.empty? ? nil : s
  end

  # Evaluate one flag of a ruleset (flags = the ruleset's flags, for prerequisites). Returns
  # {"value", "reason"[, "rule"][, "split"][, "prerequisite"]}; reason: missing, off, prerequisite, rule, split, on, rollout_in, rollout_out.
  # held: the context is in the environment's holdout (see evaluate_in); it applies to this flag and every prerequisite, so a
  # flag in a running experiment that would count the person serves its control value.
  def evaluate(f, ctx = {}, flags = {}, depth = 0, held = false)
    r = evaluate_raw(f, ctx, flags, depth, held)
    return { "value" => f["control"], "reason" => "holdout" } if held && f && f["exp"] && f.key?("control") && exposed(r)
    r
  end

  def evaluate_raw(f, ctx, flags, depth, held)
    return { "value" => nil, "reason" => "missing" } if f.nil?
    return { "value" => f["default"], "reason" => "off" } unless f["on"]
    (f["prereqs"] || []).each do |p|
      r = depth < 10 ? evaluate(flags[p["flag"]], ctx, flags, depth + 1, held) : { "reason" => "missing" }
      if %w[missing off prerequisite].include?(r["reason"]) || !scalar_eq(r["value"], p["value"])
        return { "value" => f["default"], "reason" => "prerequisite", "prerequisite" => p["flag"] }
      end
    end
    (f["rules"] || []).each_with_index do |r, i|
      next unless r["conditions"].all? { |c| match(c, ctx) }
      if r["split"] && !r["split"].empty?
        j = pick(r["split"], f["key"], ctx, blank(r["by"]) || f["rolloutBy"])
        return { "value" => r["split"][j]["value"], "reason" => "rule", "rule" => i, "split" => j }
      end
      return { "value" => r["serve"], "reason" => "rule", "rule" => i }
    end
    if f["split"] && !f["split"].empty?
      j = pick(f["split"], f["key"], ctx, f["rolloutBy"])
      return { "value" => f["split"][j]["value"], "reason" => "split", "split" => j }
    end
    return { "value" => f["value"], "reason" => "on" } if f["rollout"] >= 100
    id = ctx[blank(f["rolloutBy"]) || "userId"]
    return { "value" => f["value"], "reason" => "rollout_in" } if present?(id) && bucket(f["key"], str(id)) < f["rollout"]
    { "value" => f["default"], "reason" => "rollout_out" }
  end

  # Experiments count people in a split or a rollout (fixed rules and targets don't).
  def exposed(r)
    r.key?("split") || %w[rollout_in rollout_out].include?(r["reason"])
  end

  # Multi-context: nested hashes become dotted attributes, two levels deep ({"user" => {"key", "plan"}} -> user.key,
  # user.plan); user.key (or a single {"kind" => "user", "key"} context) becomes userId. Symbol keys are taken as strings.
  # On a clash a plain value wins over a nested one, then keys in sorted order.
  def normalize(ctx)
    return {} unless ctx.is_a?(Hash)
    out = {}
    walk = lambda do |o, pre, depth|
      ks = o.keys.map(&:to_s).sort
      get = ->(k) { o.key?(k) ? o[k] : o[k.to_sym] }
      ks.each do |k|
        v = get.call(k)
        out[pre + k] = v if !v.is_a?(Hash) && !(pre != "" && k == "kind") && !out.key?(pre + k)
      end
      ks.each { |k| walk.call(get.call(k), "#{pre}#{k}.", depth + 1) if get.call(k).is_a?(Hash) } if depth < 2
    end
    walk.call(ctx, "", 0)
    if out["userId"].nil?
      if !out["user.key"].nil? then out["userId"] = out["user.key"]
      elsif out["kind"] == "user" && !out["key"].nil? then out["userId"] = out["key"]
      end
    end
    out
  end

  # Is this (normalized) context in the environment's holdout? By userId, in its own bucket (independent of every flag).
  def held_out(h, ctx)
    !h.nil? && present?(ctx["userId"]) && bucket("holdout:#{h["id"]}", str(ctx["userId"])) < h["percent"]
  end

  # Evaluate a flag of a whole ruleset ({"holdout"?, "flags"}) for a flat or nested context: normalize, evaluate, and keep a
  # held-out person out of experiments (a flag in a running experiment that would count them gets its control value).
  def evaluate_in(rs, key, ctx = {})
    n, flags = normalize(ctx || {}), (rs && rs["flags"]) || {}
    evaluate(flags[key], n, flags, 0, held_out(rs && rs["holdout"], n))
  end

  # A ruleset from a project snapshot (GET /api/v1/snapshots/<project>: {"envs" => {env => ruleset}}), or the ruleset itself.
  def from_snapshot(doc, env)
    return doc["envs"][env] || { "flags" => {} } if doc.is_a?(Hash) && doc["envs"].is_a?(Hash)
    doc || { "flags" => {} }
  end

  # The client: keeps the ruleset fresh in background threads. snapshot: true reads the project snapshot (point url at a
  # relay or an edge cache). summaries (default on) sends how often each flag served each value (counts only) every 5 s.
  class Client
    def initialize(key:, project:, env:, url: "https://flags.vall.fyi", refresh: 30, stream: true, events: true, summaries: true, snapshot: false)
      @key, @url, @env, @every = key, url.chomp("/"), env, refresh
      @project = URI.encode_www_form_component(project).gsub("+", "%20")
      @path = "#{@project}/#{URI.encode_www_form_component(env).gsub("+", "%20")}"
      @snapshot, @events, @summaries = snapshot, events, summaries
      @rules, @etag = { "flags" => {} }, ""
      @lock, @fetch, @qlock = Mutex.new, Mutex.new, Mutex.new
      @queue, @seen, @counts, @closed, @retry = [], {}, {}, false, false
      refresh!
      @threads = [Thread.new { loop { sleep @every; break if @closed; refresh! } },
                  Thread.new { loop { sleep 5; break if @closed; flush } }]
      @threads << Thread.new { listen } if stream
    end

    def ruleset = @lock.synchronize { @rules }

    def http(uri, req, timeout: 10, &blk)
      Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", open_timeout: timeout, read_timeout: timeout) { |h| h.request(req, &blk) }
    end

    def get(kind, headers = {})
      uri = URI("#{@url}/api/v1/#{kind}/#{kind == "snapshots" ? @project : @path}")
      req = Net::HTTP::Get.new(uri)
      req["Authorization"] = "Bearer #{@key}"
      req["User-Agent"] = "vall-flags-ruby/#{VERSION}"
      headers.each { |k, v| req[k] = v }
      [uri, req]
    end

    # Fetch the ruleset now (304 when unchanged). Failures keep the last ruleset.
    def refresh!
      @fetch.synchronize do
        uri, req = get(@snapshot ? "snapshots" : "rulesets", @etag.empty? ? {} : { "If-None-Match" => @etag })
        res = http(uri, req)
        if res.code == "200"
          rules = VallFlags.from_snapshot(JSON.parse(res.body), @env)
          @lock.synchronize { @rules, @etag = rules, res["ETag"] || "" }
        elsif res.code != "304"
          LOG.warn("flags: ruleset fetch returned #{res.code}, keeping the last one")
        end
      rescue StandardError => e
        LOG.warn("flags: ruleset fetch failed, keeping the last one: #{e.message}")
      end
    end

    def listen
      until @closed
        begin
          uri, req = get("stream", "Accept" => "text/event-stream")
          Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == "https", read_timeout: 60) do |h|
            h.request(req) do |res|
              buf = +""
              res.read_body do |chunk|
                break if @closed
                buf << chunk
                while (i = buf.index("\n\n"))
                  Thread.new { refresh! } if buf[0, i].match?(/^event: ?changed/)
                  buf = buf[(i + 2)..]
                end
              end
            end
          end
        rescue StandardError
          nil
        end
        sleep 5 unless @closed
      end
    end

    def enqueue(ev)
      return unless @events
      n = @qlock.synchronize { @queue << ev if @queue.length < 10_000; @queue.length }
      Thread.new { flush } if n >= 100 && !@retry
    end

    def once(k)
      @qlock.synchronize do
        return false if @seen.key?(k)
        @seen.clear if @seen.size > 50_000
        @seen[k] = true
      end
    end

    # Evaluate one flag for a flat or nested context (multi-context, holdout); reports experiment events and counts.
    def evaluate(key, ctx = {})
      rs = ruleset
      n = VallFlags.normalize(ctx || {})
      r = VallFlags.evaluate_in(rs, key, n)
      f, id = rs["flags"][key], n["userId"]
      if f && @events && @summaries
        c = [key, JSON.generate(r["value"])]
        @qlock.synchronize { @counts[c] = (@counts[c] || 0) + 1 if @counts.size < 5000 || @counts.key?(c) }
      end
      now = (Time.now.to_f * 1000).to_i
      if r["reason"] == "holdout"
        enqueue({ "type" => "holdout", "userId" => VallFlags.str(id), "ts" => now }) if once("\0holdout\0#{VallFlags.str(id)}")
      elsif f && f["exp"] && VallFlags.present?(id) && VallFlags.exposed(r)
        if once("#{key}\0#{VallFlags.str(id)}\0#{JSON.generate(r["value"])}")
          enqueue({ "type" => "exposure", "flag" => key, "value" => r["value"], "userId" => VallFlags.str(id), "ts" => now })
        end
      end
      r
    end

    def typed(key, ctx, fallback)
      r = evaluate(key, ctx)
      v = r["value"]
      r["reason"] == "missing" || v.nil? || !yield(v) ? fallback : v
    end

    def bool(key, ctx = {}, fallback = false) = typed(key, ctx, fallback) { |v| v == true || v == false }
    def string(key, ctx = {}, fallback = "") = typed(key, ctx, fallback) { |v| v.is_a?(String) }
    def number(key, ctx = {}, fallback = 0) = typed(key, ctx, fallback) { |v| v.is_a?(Numeric) }
    def json(key, ctx = {}, fallback = nil) = typed(key, ctx, fallback) { true }

    # A goal reached by the context's userId (e.g. "signup"), for experiments; value is optional (e.g. revenue).
    def track(event, ctx = {}, value = nil)
      id = VallFlags.normalize(ctx || {})["userId"]
      return unless VallFlags.present?(id)
      ev = { "type" => "track", "event" => event.to_s, "userId" => VallFlags.str(id), "ts" => (Time.now.to_f * 1000).to_i }
      ev["value"] = value.to_f if value && value.to_f.finite? # JSON has no NaN: it would hold up every event behind it
      enqueue(ev)
    end

    # Send queued events now (also every 5 s and on close). Only userIds, values and counts leave the process. While Flags is
    # away or busy they wait and are tried again, up to 10,000.
    def flush
      loop do
        batch = @qlock.synchronize do
          unless @retry
            @counts.each { |(flag, value), n| @queue << { "type" => "summary", "flag" => flag, "value" => JSON.parse(value), "n" => n } }
            @counts = {}
          end
          @queue.shift(500)
        end
        return if batch.empty?
        code = post_events(batch)
        again = code.zero? || code == 429 || code >= 500
        @qlock.synchronize do
          @retry = again
          @queue.unshift(*batch) if again
        end
        LOG.warn("flags: events returned #{code}") if code >= 400
        return if again
      end
    end

    def post_events(batch)
      uri = URI("#{@url}/api/v1/events/#{@path}")
      req = Net::HTTP::Post.new(uri)
      req["Authorization"] = "Bearer #{@key}"
      req["Content-Type"] = "application/json"
      req["User-Agent"] = "vall-flags-ruby/#{VERSION}"
      req.body = JSON.generate({ "events" => batch })
      http(uri, req).code.to_i
    rescue StandardError => e
      LOG.warn("flags: events not sent, trying again: #{e.message}")
      0
    end
    private :post_events

    def close
      flush
      @closed = true
      @threads.each { |t| t.kill unless t == Thread.current }
    end
  end
end
