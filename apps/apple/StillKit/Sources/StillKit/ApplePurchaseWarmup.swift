import Darwin
import Foundation

// #611: Get Still Pro took seconds to open Apple's payment sheet because the app made its checks
// one after another and made three of them twice. The purchase layer (`PurchaseManager`, in the app
// target, which has no unit tests) now makes the independent reads together, makes each once, and
// starts the "already has Still Pro" read when the Still Pro screen asks for the offer. Whether an
// earlier read may stand in for a fresh one is decided here, as pure functions, so every rule has a
// real test. What never changes: the server sales check is always fresh and last, a changed offer
// stops the purchase, an owner never reaches Apple's sheet, a stale or changed store identity
// refuses, and a second tap joins the purchase already in flight.

/// What the purchase layer can see of the store identity at one moment, read without changing it.
/// `generation` moves on every identity change the app itself makes (launch configure, the sign-in
/// re-key, the sign-out reset, a purchase's own identity repair), so two observations are equal only
/// when nothing changed between them as far as the app knows. The store SDK's own identity and its
/// anonymous flag are compared too, for a change the app did not make. Held in memory only; nothing
/// here is ever logged.
public struct StoreIdentityObservation: Equatable, Sendable {
  public let generation: UInt64
  /// The Still account the store SDK is keyed to, or nil when signed out.
  public let signedInAppUserID: String?
  public let storeAppUserID: String
  public let storeIsAnonymous: Bool

  public init(generation: UInt64, signedInAppUserID: String?, storeAppUserID: String, storeIsAnonymous: Bool) {
    self.generation = generation
    self.signedInAppUserID = signedInAppUserID
    self.storeAppUserID = storeAppUserID
    self.storeIsAnonymous = storeIsAnonymous
  }

  /// The account-free V3 purchase lane: no Still account keyed, and an anonymous store identity.
  public var isAccountFreeAnonymous: Bool {
    (signedInAppUserID ?? "").isEmpty && storeIsAnonymous && !storeAppUserID.isEmpty
  }
}

/// One warmed "already has Still Pro" read: the store SDK's customer record, judged on the sellable
/// entitlement alone (ISS-0132), made under `identity`. `sellableEntitled` is nil when the read
/// failed; a failed read is never reused, so the tap reads again.
public struct WarmedOwnershipRead: Equatable, Sendable {
  public let identity: StoreIdentityObservation
  /// When the read started (monotonic nanoseconds). The start, not the end, so its age is never
  /// understated.
  public let startedAtNs: UInt64
  public let sellableEntitled: Bool?

  public init(identity: StoreIdentityObservation, startedAtNs: UInt64, sellableEntitled: Bool?) {
    self.identity = identity
    self.startedAtNs = startedAtNs
    self.sellableEntitled = sellableEntitled
  }
}

public enum ApplePurchaseWarmup {
  /// How old a warmed read may be and still stand in for a fresh one at the tap: 30 seconds. Long
  /// enough to cover opening the Still Pro screen, reading the price and tapping; short enough that a
  /// change elsewhere is soon read again. It only ever skips the store SDK's own customer-record read,
  /// which the SDK itself serves from a cache of up to five minutes; the device receipt and the server
  /// sales check are read fresh at every tap whatever this says.
  public static let maxAgeNs: UInt64 = 30_000_000_000

  /// Whether the warm-up may read anything. Only the account-free lane with an identity that is
  /// already anonymous: the warm-up never repairs an identity (only a deliberate purchase may log a
  /// stale one out), and a customer record read on an unverified identity is never trusted (R15).
  public static func mayWarm(_ identity: StoreIdentityObservation?) -> Bool {
    identity?.isAccountFreeAnonymous == true
  }

  /// Whether a warmed read may stand in for a fresh one now: it succeeded, it was made under exactly
  /// the current identity (same generation, same store identity, still account-free and anonymous),
  /// and it is no older than `maxAgeNs`. A clock that went backwards is not trusted.
  public static func reusable(_ warmed: WarmedOwnershipRead?, at identity: StoreIdentityObservation?,
                              nowNs: UInt64, maxAgeNs: UInt64 = maxAgeNs) -> Bool {
    guard let warmed, let identity, warmed.sellableEntitled != nil,
          mayWarm(warmed.identity), warmed.identity == identity,
          nowNs >= warmed.startedAtNs else { return false }
    return nowNs - warmed.startedAtNs <= maxAgeNs
  }

  /// The warmed answer the tap may use, or nil to read the customer record fresh. Only a reusable
  /// read counts. Its "owned" always stands (an owner is never sent to Apple's sheet); its "not
  /// owned" stands only when the tap's own receipt read was conclusive, so a timed-out or
  /// unverifiable receipt read is never backed by an earlier answer.
  public static func answer(_ warmed: WarmedOwnershipRead?, at identity: StoreIdentityObservation?,
                            nowNs: UInt64, receiptConclusive: Bool, maxAgeNs: UInt64 = maxAgeNs) -> Bool? {
    guard reusable(warmed, at: identity, nowNs: nowNs, maxAgeNs: maxAgeNs), let entitled = warmed?.sellableEntitled else { return nil }
    if entitled { return true }
    return receiptConclusive ? false : nil
  }
}

/// The clock for the warm-up's age and the purchase timing: monotonic nanoseconds that keep counting
/// while the device sleeps (`mach_continuous_time`). The uptime clock (`DispatchTime`,
/// `mach_absolute_time`) stops during sleep, so a read warmed an hour before a sleep could pass a
/// 30 second age check after it.
public enum PurchaseClock {
  public static func nowNs() -> UInt64 {
    var timebase = mach_timebase_info_data_t()
    mach_timebase_info(&timebase)
    let ticks = mach_continuous_time()
    let numer = UInt64(timebase.numer), denom = UInt64(max(timebase.denom, 1))
    // Split so the multiplication cannot overflow for any realistic uptime.
    return ticks / denom * numer + ticks % denom * numer / denom
  }
}

public enum ApplePurchasePreparation {
  public enum Stop: Equatable, Sendable {
    /// The device receipt already holds the sellable product: answered as a restore, no sheet.
    case alreadyOwned
    /// The offer is gone or no longer matches what the screen showed: nothing is bought.
    case offerChanged
  }

  /// What the tap's reads, made together, stop on, in the order the checks always ran: an owner is
  /// answered first (never sent to Apple's sheet, even when the offer also changed), then a changed or
  /// missing offer. Nil means go on to the identity check.
  public static func firstStop(receiptEntitled: Bool, offerMatches: Bool) -> Stop? {
    if receiptEntitled { return .alreadyOwned }
    if !offerMatches { return .offerChanged }
    return nil
  }

  /// Whether the purchase step may use the tap's own receipt read, identity check, package and
  /// pre-charge transaction read instead of making them again. Only for the V3 lane (those reads are
  /// sellable-only, so the 2.x lane that counts the historical product never takes them), only when
  /// they were made under an account-free anonymous identity, and only while exactly that identity
  /// still holds. Anything else is a changed identity, which refuses.
  public static func reusable(preparedUnder prepared: StoreIdentityObservation, current: StoreIdentityObservation?,
                              historicalCountsAsOwned: Bool) -> Bool {
    !historicalCountsAsOwned && prepared.isAccountFreeAnonymous && current == prepared
  }
}

/// The steps of one purchase attempt the privacy-safe purchase log times (#611). Names only.
public enum PurchaseTimingStep: String, CaseIterable, Sendable {
  case receipt, offer, latestTransaction
  /// The receipt, offer and latest-transaction reads together, from their common start to the last.
  case reads
  case identity
  /// A fresh read of the store SDK's customer record.
  case storeOwnership
  /// The wait for a warmed customer-record read (zero when it was already done).
  case storeOwnershipWarm
  /// The server sales check, from entering the sales boundary to the purchase call or its refusal.
  case serverSalesCheck
}

/// How a timed attempt ended before or at the purchase call. Names only.
public enum PurchaseTimingStop: String, Sendable {
  case purchaseCall, alreadyOwned, offerChanged, staleIdentity, notReady, notForSale
}

/// Per-step durations for one purchase attempt, rendered once as one line of step names and whole
/// milliseconds: nothing else can enter it, so the log may mark it public. The clock is the caller's
/// (monotonic nanoseconds), which keeps this pure.
public struct PurchaseStepTimer: Sendable, Equatable {
  public let startNs: UInt64
  private var durations: [PurchaseTimingStep: UInt64] = [:]
  private var finished = false

  public init(startNs: UInt64) { self.startNs = startNs }

  public mutating func record(_ step: PurchaseTimingStep, fromNs: UInt64, toNs: UInt64) {
    durations[step] = toNs >= fromNs ? (toNs - fromNs) / 1_000_000 : 0
  }

  public func milliseconds(_ step: PurchaseTimingStep) -> UInt64? { durations[step] }

  /// The summary line, the first time only; nil after that, so each attempt logs once.
  public mutating func finish(_ stop: PurchaseTimingStop, atNs: UInt64) -> String? {
    guard !finished else { return nil }
    finished = true
    let steps = PurchaseTimingStep.allCases.compactMap { step in durations[step].map { "\(step.rawValue)=\($0)ms" } }
    let total = atNs >= startNs ? (atNs - startNs) / 1_000_000 : 0
    return (steps + ["total=\(total)ms", "end=\(stop.rawValue)"]).joined(separator: " ")
  }
}
