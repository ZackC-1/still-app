import XCTest

/// #611: a deterministic, MODELLED comparison of the wait between tapping Get Still Pro and the
/// purchase call (after which Apple loads its own sheet). StoreKit and the store SDK cannot run under
/// `swift test`, and the real purchase account must not be touched, so this runs the old sequential
/// step graph and the new one over the same per-step latencies and compares the totals. Real-device
/// numbers come from the purchase log's timing line (`PurchaseStepTimer`).
///
/// Latencies (milliseconds):
/// - server sales check: 215, the median of 10 timed requests to the public, read-only
///   product-policy endpoint from a desktop on 8 Dec 2026 (174 to 538, mean 250); 538 for the slow case;
/// - receipt read and latest-transaction read (StoreKit, on device): 50 each, assumed typical;
/// - offer read and customer-record read (store SDK, one network round trip each): 250, assumed typical;
/// - identity check: 0 (an in-memory flag; the logOut repair runs only for a stale identity);
/// - latest-transaction read, worst case: 3000, its bound.
///
/// Those store SDK values are the COLD-CACHE upper bound: every SDK read is a network trip. In the
/// usual WARM-CACHE case the SDK already holds the offer (fetched when the Still Pro screen opened,
/// so 0) and serves the customer record from its own cache (10, within 0 to 20).
final class ApplePurchaseWaitModelTests: XCTestCase {
  enum Step: String { case receipt, offer, identity, receipt2, identity2, storeOwnership, offer2, latestTransaction, serverSalesCheck }

  struct Latency {
    var receipt = 50, offer = 250, identity = 0, storeOwnership = 250, latestTransaction = 50, serverSalesCheck = 215
    func of(_ step: Step) -> Int {
      switch step {
      case .receipt, .receipt2: return receipt
      case .offer, .offer2: return offer
      case .identity, .identity2: return identity
      case .storeOwnership: return storeOwnership
      case .latestTransaction: return latestTransaction
      case .serverSalesCheck: return serverSalesCheck
      }
    }
  }

  /// A step starts when every step it depends on has finished; the total is the last finish.
  private func total(_ graph: [(Step, [Step])], _ latency: Latency) -> Int {
    var finish: [Step: Int] = [:]
    for (step, after) in graph {
      finish[step] = (after.map { finish[$0]! }.max() ?? 0) + latency.of(step)
    }
    return finish.values.max() ?? 0
  }

  /// Before #611: every check one after another, three of them twice.
  private let old: [(Step, [Step])] = [
    (.receipt, []), (.offer, [.receipt]), (.identity, [.offer]),
    (.receipt2, [.identity]), (.identity2, [.receipt2]), (.storeOwnership, [.identity2]),
    (.offer2, [.storeOwnership]), (.latestTransaction, [.offer2]), (.serverSalesCheck, [.latestTransaction]),
  ]

  /// After #611, a cold tap: the receipt, offer and latest-transaction reads together; the identity
  /// check once they are all in; the customer-record read started at the tap alongside them (only
  /// on an identity already anonymous) and awaited before the sales check, which stays last.
  private let newCold: [(Step, [Step])] = [
    (.receipt, []), (.offer, []), (.latestTransaction, []), (.storeOwnership, []),
    (.identity, [.receipt, .offer, .latestTransaction]),
    (.serverSalesCheck, [.identity, .storeOwnership]),
  ]

  /// After #611, with the customer record already warmed when the Still Pro screen asked for the offer.
  private let newWarm: [(Step, [Step])] = [
    (.receipt, []), (.offer, []), (.latestTransaction, []),
    (.identity, [.receipt, .offer, .latestTransaction]),
    (.serverSalesCheck, [.identity]),
  ]

  func testModelledWaitBeforeThePurchaseCall() {
    let typical = Latency()
    var slowSales = Latency(); slowSales.serverSalesCheck = 538
    var worstTransaction = Latency(); worstTransaction.latestTransaction = 3000
    let rows: [(String, Latency, old: Int, cold: Int, warm: Int)] = [
      ("typical", typical, 1115, 465, 465),
      ("slow sales check (538 ms)", slowSales, 1438, 788, 788),
      ("latest-transaction read at its 3 s bound", worstTransaction, 4065, 3215, 3215),
    ]
    print("#611 MODELLED wait from tap to purchase call (ms), cold SDK cache upper bound unless noted: case | before | after, cold tap | after, warmed")
    for row in rows {
      let before = total(old, row.1), cold = total(newCold, row.1), warm = total(newWarm, row.1)
      print("#611 MODELLED \(row.0) | \(before) | \(cold) | \(warm)")
      XCTAssertEqual(before, row.old, row.0)
      XCTAssertEqual(cold, row.cold, row.0)
      XCTAssertEqual(warm, row.warm, row.0)
      XCTAssertLessThan(cold, before)
      XCTAssertLessThanOrEqual(warm, cold)
    }
    // Warm SDK cache: offer 0, customer record 10 (and 20, the top of the cached range).
    for (record, expected) in [(10, (375, 265, 265)), (20, (385, 265, 265))] {
      var warmCache = Latency(); warmCache.offer = 0; warmCache.storeOwnership = record
      let before = total(old, warmCache), cold = total(newCold, warmCache), warm = total(newWarm, warmCache)
      print("#611 MODELLED warm SDK cache (offer 0, customer record \(record)) | \(before) | \(cold) | \(warm)")
      XCTAssertEqual(before, expected.0); XCTAssertEqual(cold, expected.1); XCTAssertEqual(warm, expected.2)
      XCTAssertLessThan(cold, before)
    }
    // A slow customer-record read is what the warm-up removes from the tap.
    var slowRecord = Latency(); slowRecord.storeOwnership = 800
    print("#611 MODELLED slow customer record (800 ms) | \(total(old, slowRecord)) | \(total(newCold, slowRecord)) | \(total(newWarm, slowRecord))")
    XCTAssertEqual(total(old, slowRecord), 1665)
    XCTAssertEqual(total(newCold, slowRecord), 1015)
    XCTAssertEqual(total(newWarm, slowRecord), 465)
  }

  /// The sales check is the last step in every graph: nothing runs after it before the purchase call,
  /// and it depends on every other step, so it can never be answered before the other checks finish.
  func testTheServerSalesCheckIsLastInEveryGraph() {
    for graph in [old, newCold, newWarm] {
      XCTAssertEqual(graph.last?.0, .serverSalesCheck)
      var reaches: [Step: Set<Step>] = [:]
      for (step, after) in graph { reaches[step] = after.reduce(into: Set(after)) { $0.formUnion(reaches[$1] ?? []) } }
      XCTAssertEqual(reaches[.serverSalesCheck], Set(graph.dropLast().map(\.0)))
    }
  }
}
