import Foundation

/// The current store identity. The identity port returns nil before the store SDK is configured.
public typealias StoreIdentityReading = (signedInAppUserID: String?, storeAppUserID: String, storeIsAnonymous: Bool)

/// The read in flight and the cache epoch when the tap began.
public struct WarmupTicket: Sendable {
  let epoch: UInt64
  let read: Task<WarmedOwnershipRead, Never>?
}

/// Owns the read-only purchase warm-up state. Identity or epoch changes fence off late reads.
/// The coordinator never changes the store identity or writes entitlement.
@MainActor
public final class ApplePurchaseWarmupCache {
  private let readIdentity: @MainActor () -> StoreIdentityReading?
  private let readOwnership: @MainActor () async -> Bool?
  private let clock: () -> UInt64

  private var generation: UInt64 = 0
  private var epoch: UInt64 = 0
  private var warmed: WarmedOwnershipRead?
  private var inFlight: Task<WarmedOwnershipRead, Never>?
  private var inFlightIdentity: StoreIdentityObservation?

  public init(readIdentity: @escaping @MainActor () -> StoreIdentityReading?,
              readOwnership: @escaping @MainActor () async -> Bool?,
              clock: @escaping () -> UInt64) {
    self.readIdentity = readIdentity
    self.readOwnership = readOwnership
    self.clock = clock
  }

  public func identity() -> StoreIdentityObservation? {
    guard let reading = readIdentity() else { return nil }
    return StoreIdentityObservation(generation: generation, signedInAppUserID: reading.signedInAppUserID,
      storeAppUserID: reading.storeAppUserID, storeIsAnonymous: reading.storeIsAnonymous)
  }

  public func invalidateIdentity() {
    generation &+= 1
    forget()
  }

  public func forget() {
    epoch &+= 1
    warmed = nil
    inFlight = nil
    inFlightIdentity = nil
  }

  @discardableResult
  public func warm() -> Task<WarmedOwnershipRead, Never>? {
    guard let identity = identity(), ApplePurchaseWarmup.mayWarm(identity) else { return nil }
    if let inFlight, inFlightIdentity == identity { return inFlight }
    let startedAt = clock()
    if ApplePurchaseWarmup.reusable(warmed, at: identity, nowNs: startedAt) { return nil }
    let epoch = self.epoch
    let task = Task { @MainActor in
      let read = WarmedOwnershipRead(identity: identity, startedAtNs: startedAt,
        sellableEntitled: await self.readOwnership())
      if self.identity() == identity, self.epoch == epoch { self.warmed = read }
      if self.epoch == epoch, self.inFlightIdentity == identity {
        self.inFlight = nil
        self.inFlightIdentity = nil
      }
      return read
    }
    inFlight = task
    inFlightIdentity = identity
    return task
  }

  public func beginTap() -> WarmupTicket {
    let epoch = self.epoch
    let read = warm()
    return WarmupTicket(epoch: epoch, read: read)
  }

  /// Answers one purchase tap. Nil tells the caller to fetch ownership directly.
  public func answer(_ ticket: WarmupTicket, receiptConclusive: Bool) async -> Bool? {
    let warmed: WarmedOwnershipRead?
    if let read = ticket.read {
      warmed = await read.value
    } else {
      warmed = self.warmed
    }
    guard epoch == ticket.epoch else { return nil }
    let answer = ApplePurchaseWarmup.answer(warmed, at: identity(), nowNs: clock(),
      receiptConclusive: receiptConclusive)
    if answer != nil { self.warmed = nil }
    return answer
  }
}
