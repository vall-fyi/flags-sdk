// vAll Flags client for iOS, macOS, tvOS, watchOS (Swift 5.9+, Foundation only, one file).
// Download: curl -o VallFlags.swift https://flags.vall.fyi/sdk/swift/VallFlags.swift
//
//   let flags = await VallFlagsClient.create(key: "vfc_…", context: ["userId": .string(user.id), "plan": "pro"])
//   if flags.bool("new-checkout") { … }
//   let stop = flags.onChange { _ in refreshUI() }              // a flag changed (pushed within seconds on Apple platforms)
//   await flags.identify(["user": ["key": "u_42"], "organization": ["plan": "team"]])   // sign-in, plan change
//
// The key is a public client key (project → Environments), the same as the browser client's: it only sees flags marked
// "Available to browsers", and the server evaluates them, so targeting rules and user lists never reach the device.
// `bootstrap` takes values your server already evaluated so the first screen doesn't wait for the network. Values stay in
// memory; call refresh() when the app comes to the foreground. Experiments: values evaluated for a userId count as exposures
// on the server; track("signup") reports a goal.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A JSON value: contexts and flag values. Literals work: ["userId": "u1", "beta": true, "seats": 5].
public enum FlagValue: Codable, Equatable, Sendable, ExpressibleByStringLiteral, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
  ExpressibleByFloatLiteral, ExpressibleByDictionaryLiteral, ExpressibleByArrayLiteral, ExpressibleByNilLiteral {
  case string(String), number(Double), bool(Bool), object([String: FlagValue]), array([FlagValue]), null

  public init(stringLiteral v: String) { self = .string(v) }
  public init(booleanLiteral v: Bool) { self = .bool(v) }
  public init(integerLiteral v: Int) { self = .number(Double(v)) }
  public init(floatLiteral v: Double) { self = .number(v) }
  public init(dictionaryLiteral e: (String, FlagValue)...) { self = .object(Dictionary(e, uniquingKeysWith: { _, b in b })) }
  public init(arrayLiteral e: FlagValue...) { self = .array(e) }
  public init(nilLiteral: ()) { self = .null }

  public init(from d: Decoder) throws {
    let c = try d.singleValueContainer()
    if c.decodeNil() { self = .null }
    else if let b = try? c.decode(Bool.self) { self = .bool(b) }
    else if let n = try? c.decode(Double.self) { self = .number(n) }
    else if let s = try? c.decode(String.self) { self = .string(s) }
    else if let a = try? c.decode([FlagValue].self) { self = .array(a) }
    else { self = .object(try c.decode([String: FlagValue].self)) }
  }
  public func encode(to e: Encoder) throws {
    var c = e.singleValueContainer()
    switch self {
    case .string(let s): try c.encode(s)
    case .number(let n): try c.encode(n)
    case .bool(let b): try c.encode(b)
    case .object(let o): try c.encode(o)
    case .array(let a): try c.encode(a)
    case .null: try c.encodeNil()
    }
  }
  public var boolValue: Bool? { if case .bool(let b) = self { return b }; return nil }
  public var stringValue: String? { if case .string(let s) = self { return s }; return nil }
  public var numberValue: Double? { if case .number(let n) = self { return n }; return nil }
}

public final class VallFlagsClient: @unchecked Sendable {
  private let base: URL
  private let session: URLSession
  private let streamOn: Bool
  private let lock = NSLock()
  private var values: [String: FlagValue] = [:]
  private var context: [String: FlagValue]
  private var seq = 0
  private var stale = false
  private var goals: [FlagValue] = []
  private struct Refused: Error {}
  private var subs: [UUID: ([String: FlagValue]) -> Void] = [:]
  private var streamTask: Task<Void, Never>?
  private func sync<T>(_ body: () throws -> T) rethrows -> T { lock.lock(); defer { lock.unlock() }; return try body() }

  /// Creates the client and loads values (returns at once with `bootstrap` values when given).
  public static func create(key: String, context: [String: FlagValue] = [:], url: URL = URL(string: "https://flags.vall.fyi")!,
                            bootstrap: [String: FlagValue]? = nil, stream: Bool = true, session: URLSession = .shared) async -> VallFlagsClient {
    let c = VallFlagsClient(key: key, context: context, url: url, bootstrap: bootstrap, stream: stream, session: session)
    if bootstrap == nil { await c.refresh() } else { Task { await c.refresh() } }
    c.listen()
    return c
  }

  public init(key: String, context: [String: FlagValue] = [:], url: URL = URL(string: "https://flags.vall.fyi")!,
              bootstrap: [String: FlagValue]? = nil, stream: Bool = true, session: URLSession = .shared) {
    base = url.appendingPathComponent("client/v1").appendingPathComponent(key)
    self.context = context
    self.session = session
    streamOn = stream
    values = bootstrap ?? [:]
  }

  private func post(_ path: String, _ body: [String: FlagValue]) async throws -> [String: FlagValue] {
    var r = URLRequest(url: base.appendingPathComponent(path))
    r.httpMethod = "POST"
    r.setValue("text/plain", forHTTPHeaderField: "Content-Type")
    r.setValue("vall-flags-swift/0.5.4", forHTTPHeaderField: "User-Agent")
    r.httpBody = try JSONEncoder().encode(body)
    r.timeoutInterval = 10
    let (data, res) = try await session.data(for: r)
    if let s = (res as? HTTPURLResponse)?.statusCode, (400..<500).contains(s), s != 429 {
      NSLog("flags: %@ returned %d", path, s)
      throw Refused()
    }
    guard let h = res as? HTTPURLResponse, (200..<300).contains(h.statusCode) else {
      throw URLError(.badServerResponse, userInfo: [NSLocalizedDescriptionKey: "flags: \(path) returned \((res as? HTTPURLResponse)?.statusCode ?? 0)"])
    }
    if case .object(let o) = try JSONDecoder().decode(FlagValue.self, from: data) { return o }
    return [:]
  }

  /// Re-evaluates for the current context. Failures keep the last values.
  public func refresh() async {
    let (n, ctx): (Int, [String: FlagValue]) = sync { seq += 1; return (seq, context) }
    do {
      let r = try await post("evaluate", ["context": .object(ctx)])
      guard case .object(let flags)? = r["flags"] else { return }
      let subs: [([String: FlagValue]) -> Void]? = sync {
        guard n == seq else { return nil } // a newer load wins
        values = flags
        stale = false
        return Array(self.subs.values)
      }
      subs?.forEach { $0(flags) }
      await sendGoals()
    } catch {
      sync { stale = true }
      NSLog("flags: keeping the last values: %@", error.localizedDescription)
    }
  }

  // Server-sent events: "changed" → refresh. Apple platforms only (URLSession.bytes); elsewhere call refresh() yourself.
  private func listen() {
    #if canImport(Darwin)
    guard streamOn, #available(iOS 15, macOS 12, tvOS 15, watchOS 8, *) else { return }
    streamTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { return }
        do {
          let (bytes, _) = try await self.session.bytes(from: self.base.appendingPathComponent("stream"))
          for try await line in bytes.lines {
            let e = line.replacingOccurrences(of: " ", with: "")
            // What changed while the stream was away isn't sent again, and a read can fail: "ready" or the next "ping" (25 s) reads again.
            if e == "event:changed" || ((e == "event:ready" || e == "event:ping") && self.sync({ self.stale })) { await self.refresh() }
          }
        } catch {}
        self.sync { self.stale = true }
        try? await Task.sleep(nanoseconds: 5_000_000_000)
      }
    }
    #endif
  }

  private func get(_ k: String) -> FlagValue? { sync { values[k] } }
  public func bool(_ key: String, _ fallback: Bool = false) -> Bool { get(key)?.boolValue ?? fallback }
  public func string(_ key: String, _ fallback: String = "") -> String { get(key)?.stringValue ?? fallback }
  public func number(_ key: String, _ fallback: Double = 0) -> Double { get(key)?.numberValue ?? fallback }
  public func json(_ key: String, _ fallback: FlagValue = .null) -> FlagValue { let v = get(key); return v == nil || v == .null ? fallback : v! }
  public func all() -> [String: FlagValue] { sync { values } }

  /// New person or attributes (sign-in, plan change): re-evaluates.
  public func identify(_ next: [String: FlagValue]) async { sync { context = next }; await refresh() }

  /// Called with all values whenever they change. Returns a function that unsubscribes.
  @discardableResult public func onChange(_ fn: @escaping ([String: FlagValue]) -> Void) -> () -> Void {
    let id = UUID()
    sync { subs[id] = fn }
    return { [weak self] in self?.sync { _ = self?.subs.removeValue(forKey: id) } }
  }

  private var userId: FlagValue? {
    sync {
      if let u = context["userId"], u != .null { return u }
      if case .object(let user)? = context["user"], let k = user["key"] { return k }
      return nil
    }
  }

  /// Early access features people can opt into, with `enrolled` for the context's userId.
  public func earlyAccess() async throws -> [FlagValue] {
    let r = try await post("early-access", ["userId": userId ?? .null])
    if case .array(let a)? = r["features"] { return a }
    return []
  }

  /// Opt in (or out with false); the flag turns on for this userId within seconds.
  @discardableResult public func enroll(_ flag: String, _ on: Bool = true) async throws -> [FlagValue] {
    let r = try await post("early-access", ["userId": userId ?? .null, "flag": .string(flag), "enroll": .bool(on)])
    await refresh()
    if case .array(let a)? = r["features"] { return a }
    return []
  }

  /// A goal reached by the context's userId (e.g. "signup"), for experiments; value is optional (e.g. revenue).
  public func track(_ event: String, value: Double? = nil) async {
    guard let id = userId else { return }
    let uid: String
    switch id {
    case .string(let s): uid = s
    case .number(let n): uid = n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
    default: return
    }
    var ev: [String: FlagValue] = ["type": "track", "event": .string(event), "userId": .string(uid)]
    if let value, value.isFinite { ev["value"] = .number(value) }
    sync { if goals.count < 1000 { goals.append(.object(ev)) } }
    await sendGoals()
  }

  // Goals the server didn't take (no connection, a restart) wait and go with the next one or the next read of the values.
  private func sendGoals() async {
    while true {
      let batch: [FlagValue] = sync { let b = Array(goals.prefix(50)); goals.removeFirst(b.count); return b }
      if batch.isEmpty { return }
      do { _ = try await post("events", ["events": .array(batch)]) } catch is Refused {} catch {
        sync { goals.insert(contentsOf: batch, at: 0); stale = true }
        return
      }
    }
  }

  public func close() { streamTask?.cancel() }
}

