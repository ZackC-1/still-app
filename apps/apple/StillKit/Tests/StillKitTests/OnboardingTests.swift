import XCTest
import Combine
@testable import StillKit

/// The testable core of onboarding (U18): the screen-3 status copy and the first-launch gate. The
/// SwiftUI screens and the SFSafariExtensionManager probe are validated on-device (human checkpoint);
/// the pure logic the UI depends on is proven here.
final class OnboardingTests: XCTestCase {
  @MainActor private func expectStatus(
    _ expected: SafariExtensionStatus, from observer: OnboardingStatusObserver,
    after action: () -> Void
  ) async {
    let changed = expectation(description: "Badge becomes \(expected)")
    let observation = observer.$status.first(where: { $0 == expected }).sink { _ in changed.fulfill() }
    defer { observation.cancel() }
    action()
    await fulfillment(of: [changed], timeout: 1)
    XCTAssertEqual(observer.status, expected)
  }

  @MainActor func testLiveStatusTracksBothDirectionsAndCoalescesChecks() async {
    let observer = OnboardingStatusObserver()
    var next = SafariExtensionStatus.enabled
    var calls = 0
    let check: () async -> SafariExtensionStatus = { calls += 1; return next }
    await expectStatus(.enabled, from: observer) {
      observer.setActive(true, check: check)
      observer.refresh(check: check)
    }
    XCTAssertEqual(calls, 1)
    next = .disabled
    await expectStatus(.disabled, from: observer) { observer.refresh(check: check) }
    next = .enabled
    await expectStatus(.enabled, from: observer) { observer.refresh(check: check) }
  }

  @MainActor func testInactiveLateReplyCannotReplaceForegroundRead() async throws {
    let observer = OnboardingStatusObserver()
    let started = expectation(description: "Original read started")
    let returned = expectation(description: "Original read returned late")
    var oldReply: CheckedContinuation<SafariExtensionStatus, Never>?
    observer.setActive(true, check: {
      let result = await withCheckedContinuation { continuation in
        oldReply = continuation
        started.fulfill()
      }
      returned.fulfill()
      return result
    })
    await fulfillment(of: [started], timeout: 1)
    let reply = try XCTUnwrap(oldReply)
    observer.refresh(check: { XCTFail("An in-flight read must be coalesced"); return .unknown })
    observer.setActive(false, check: { .unknown })
    observer.refresh(check: { XCTFail("Inactive screen must not poll"); return .enabled })
    await expectStatus(.disabled, from: observer) {
      observer.setActive(true, check: { .disabled })
    }
    reply.resume(returning: .enabled)
    await fulfillment(of: [returned], timeout: 1)
    XCTAssertEqual(observer.status, .disabled)
    observer.setActive(false, check: { .unknown })
  }

  // ── "Check again" with an answer (the Safari setup sheet, ISS-0075) ─────────────────────────────

  @MainActor func testCheckAgainHandsBackTheStatusItRead() async {
    let observer = OnboardingStatusObserver()
    var next = SafariExtensionStatus.disabled
    await expectStatus(.disabled, from: observer) { observer.setActive(true, check: { next }) }
    next = .enabled
    let answered = expectation(description: "Check again answered")
    var seen: [SafariExtensionStatus] = []
    observer.refresh(check: { next }, then: { seen.append($0); answered.fulfill() })
    await fulfillment(of: [answered], timeout: 1)
    XCTAssertEqual(seen, [.enabled])
    XCTAssertEqual(observer.status, .enabled)
    observer.setActive(false, check: { .unknown })
  }

  @MainActor func testCheckAgainJoinsTheReadInFlightInsteadOfDroppingTheTap() async throws {
    let observer = OnboardingStatusObserver()
    let started = expectation(description: "Poll read started")
    var pending: CheckedContinuation<SafariExtensionStatus, Never>?
    var calls = 0
    observer.setActive(true, check: {
      calls += 1
      return await withCheckedContinuation { continuation in
        pending = continuation
        started.fulfill()
      }
    })
    await fulfillment(of: [started], timeout: 1)
    let answered = expectation(description: "Check again answered by the same read")
    var seen: [SafariExtensionStatus] = []
    observer.refresh(
      check: { XCTFail("A read in flight must be joined"); return .unknown },
      then: { seen.append($0); answered.fulfill() })
    try XCTUnwrap(pending).resume(returning: .enabled)
    await fulfillment(of: [answered], timeout: 1)
    XCTAssertEqual(seen, [.enabled])
    XCTAssertEqual(calls, 1)
    observer.setActive(false, check: { .unknown })
  }

  @MainActor func testAnAbandonedCheckNeverAnswers() async throws {
    let observer = OnboardingStatusObserver()
    // Inactive: nothing is read and nothing answers.
    observer.refresh(check: { XCTFail("Inactive screen must not read"); return .enabled },
                     then: { _ in XCTFail("Inactive screen must not answer") })
    let started = expectation(description: "Read started")
    var pending: CheckedContinuation<SafariExtensionStatus, Never>?
    observer.setActive(true, check: {
      await withCheckedContinuation { continuation in
        pending = continuation
        started.fulfill()
      }
    })
    await fulfillment(of: [started], timeout: 1)
    observer.refresh(check: { .enabled }, then: { _ in XCTFail("An abandoned read must not answer") })
    // The person leaves the app: the read in flight is abandoned with its waiting tap.
    observer.setActive(false, check: { .unknown })
    try XCTUnwrap(pending).resume(returning: .enabled)
    await expectStatus(.disabled, from: observer) { observer.setActive(true, check: { .disabled }) }
    observer.setActive(false, check: { .unknown })
  }

  func testStatusHeadlinesMatchBrainstormCopy() {
    XCTAssertEqual(SafariExtensionStatus.enabled.headline, "You’re all set")
    XCTAssertEqual(SafariExtensionStatus.disabled.headline, "Not on yet")
    XCTAssertEqual(SafariExtensionStatus.unknown.headline, "Turn it on in Safari")
  }

  func testOnlyEnabledIsConfirmed() {
    XCTAssertTrue(SafariExtensionStatus.enabled.isConfirmedEnabled)
    XCTAssertFalse(SafariExtensionStatus.disabled.isConfirmedEnabled)
    XCTAssertFalse(SafariExtensionStatus.unknown.isConfirmedEnabled)
  }

  // ── Screen-3 enable-step copy (OnboardingCopy) ─────────────────────────────────────────────────

  func testSafariHelpMatchesWebSetupOnBothIOSDestinations() {
    XCTAssertEqual(OnboardingCopy.safariSubheading, "To use Still in Safari:")
    for location in [EnableLocation.settingsAppStillPage, .settingsAppSafariExtensionPage] {
      for modern in [true, false] {
        XCTAssertEqual(OnboardingCopy.enableSteps(for: location, iOS18OrLater: modern), [
          "Open the Settings app.",
          modern ? "Go to Apps, then Safari, then Extensions." : "Go to Safari, then Extensions.",
          "Turn on Still and allow it on YouTube, Instagram, Facebook and TikTok.",
        ])
      }
    }
  }

  func testSafariHelpMatchesWebSetupOnMac() {
    XCTAssertEqual(OnboardingCopy.enableSteps(for: .safariExtensionSettings), [
      "Open Safari, then Settings, then Extensions.",
      "Turn on Still.",
      "Allow it on YouTube, Instagram, Facebook and TikTok.",
    ])
  }

  func testTheButtonLabelDescribesWhereThatButtonActuallyGoes() {
    // Matching the step is not enough. The pair agreed once on a phrase that was false: on iOS the
    // button opens the Settings app (Still's own page before iOS 26.2, Still's Safari extension
    // page from 26.2), because that is as close as a containing app can get. A label naming Safari
    // there promises a screen nothing opens.
    for location in [EnableLocation.settingsAppStillPage, .settingsAppSafariExtensionPage] {
      XCTAssertTrue(location.isSettingsApp)
      XCTAssertEqual(OnboardingCopy.openButtonTitle(for: location), "Open Settings")
      XCTAssertFalse(
        OnboardingCopy.openButtonTitle(for: location).lowercased().contains("safari"),
        "a Settings-app button cannot claim to open anything in Safari"
      )
    }
    // macOS does land in Safari's own settings, at the Extensions pane, through
    // SFSafariApplication.showPreferencesForExtension, so there the label says so.
    XCTAssertFalse(EnableLocation.safariExtensionSettings.isSettingsApp)
    XCTAssertTrue(
      OnboardingCopy.openButtonTitle(for: .safariExtensionSettings).lowercased().contains("safari"),
      "the Safari-settings button should say where it goes"
    )
  }

  func testGateShowsUntilMarkedComplete() {
    let defaults = UserDefaults(suiteName: "still.onboarding.tests")!
    OnboardingGate.reset(defaults)
    XCTAssertTrue(OnboardingGate.shouldShow(defaults), "fresh install should show onboarding")

    OnboardingGate.markComplete(defaults)
    XCTAssertFalse(OnboardingGate.shouldShow(defaults), "completed onboarding must not re-show")

    OnboardingGate.reset(defaults)
    XCTAssertTrue(OnboardingGate.shouldShow(defaults), "reset re-enables onboarding")
  }
}
