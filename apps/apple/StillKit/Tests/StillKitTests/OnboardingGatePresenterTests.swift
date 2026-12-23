import XCTest
@testable import StillKit

/// One gate, one presenter: the App Group "completed" flag is read by exactly one of the SwiftUI
/// flow or the web D12 flow, chosen once per launch from the app's Info.plist.
final class OnboardingGatePresenterTests: XCTestCase {
  private var defaults: UserDefaults!

  override func setUp() {
    super.setUp()
    defaults = UserDefaults(suiteName: "still.onboarding.presenter.tests")!
    OnboardingGate.reset(defaults)
  }

  override func tearDown() {
    OnboardingGate.reset(defaults)
    super.tearDown()
  }

  private var appleRoot: URL {
    // …/apps/apple/StillKit/Tests/StillKitTests/<this file> → …/apps/apple
    URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
  }

  func testBothAppsSelectWebSetupAndRespectExistingCompletions() throws {
    XCTAssertEqual(OnboardingGate.presenterInfoKey, "StillOnboardingPresenter")
    for platform in ["iOS", "macOS"] {
      let url = appleRoot.appendingPathComponent("Still/\(platform) (App)/Info.plist")
      let info = try PropertyListSerialization.propertyList(from: Data(contentsOf: url), format: nil) as? [String: Any]
      let value = info?[OnboardingGate.presenterInfoKey]
      let presenter = OnboardingGate.presenter(fromInfoValue: value, webUIIndexHTML: { self.d12Bundle })
      XCTAssertEqual(presenter, .web)
      OnboardingGate.reset(defaults)
      XCTAssertTrue(OnboardingGate.webShouldShow(presenter: presenter, defaults: defaults))
      XCTAssertNil(OnboardingGate.nativeInitialStep(presenter: presenter, defaults: defaults))
      defaults.set(true, forKey: "still.onboarding.completed.v1")
      XCTAssertFalse(OnboardingGate.webShouldShow(presenter: presenter, defaults: defaults))
      XCTAssertNil(OnboardingGate.nativeInitialStep(presenter: presenter, defaults: defaults))
    }
  }

  func testExtensionsAndBuildSettingsDoNotOverrideTheAppPresenter() throws {
    for path in ["Still/iOS (Extension)/Info.plist", "Still/macOS (Extension)/Info.plist",
                 "Still/Still.xcodeproj/project.pbxproj"] {
      let text = try String(contentsOf: appleRoot.appendingPathComponent(path), encoding: .utf8)
      XCTAssertFalse(text.contains(OnboardingGate.presenterInfoKey), path)
    }
  }

  func testAMissingKeyKeepsSwiftUI() {
    XCTAssertEqual(OnboardingGate.presenter(fromInfoValue: nil), .swiftUI)
  }

  func testOnlyTheExactWebStringSelectsTheWebFlow() {
    XCTAssertEqual(OnboardingGate.presenter(fromInfoValue: "web"), .web)
    for value: Any in ["", "Web", "WEB", " web", "web ", "swiftui", "native", true, 1, ["web"]] {
      XCTAssertEqual(
        OnboardingGate.presenter(fromInfoValue: value), .swiftUI,
        "\(value) must fall back to SwiftUI")
    }
  }

  func testTheTwoPresentersNeverBothShow() {
    for presenter in OnboardingPresenterChoice.allCases {
      for completed in [false, true] {
        for debugStep in [nil, 0, 2] as [Int?] {
          OnboardingGate.reset(defaults)
          if completed { OnboardingGate.markComplete(defaults) }
          let native = OnboardingGate.nativeInitialStep(
            presenter: presenter, defaults: defaults, debugForcedStep: debugStep) != nil
          let web = OnboardingGate.webShouldShow(presenter: presenter, defaults: defaults)
          XCTAssertFalse(
            native && web,
            "both presenters showed: presenter=\(presenter) completed=\(completed) debug=\(String(describing: debugStep))")
        }
      }
    }
  }

  func testSwiftUIPresenterBehavesExactlyAsBefore() {
    XCTAssertEqual(OnboardingGate.nativeInitialStep(presenter: .swiftUI, defaults: defaults), 0)
    XCTAssertFalse(OnboardingGate.webShouldShow(presenter: .swiftUI, defaults: defaults))
    OnboardingGate.markComplete(defaults)
    XCTAssertNil(OnboardingGate.nativeInitialStep(presenter: .swiftUI, defaults: defaults))
    // The DEBUG screenshot hook still bypasses the gate for the SwiftUI flow, as it did before.
    XCTAssertEqual(
      OnboardingGate.nativeInitialStep(presenter: .swiftUI, defaults: defaults, debugForcedStep: 2), 2)
  }

  func testWebPresenterOwnsTheGateAndTheNativeFlowStaysDown() {
    XCTAssertTrue(OnboardingGate.webShouldShow(presenter: .web, defaults: defaults))
    XCTAssertNil(OnboardingGate.nativeInitialStep(presenter: .web, defaults: defaults))
    XCTAssertNil(
      OnboardingGate.nativeInitialStep(presenter: .web, defaults: defaults, debugForcedStep: 1),
      "the DEBUG hook must not stack the native sheet over the web onboarding")

    XCTAssertTrue(OnboardingGate.completeFromWeb(presenter: .web, defaults: defaults))
    XCTAssertFalse(OnboardingGate.shouldShow(defaults), "web completion writes the one shared gate")
    XCTAssertFalse(OnboardingGate.webShouldShow(presenter: .web, defaults: defaults))
    XCTAssertTrue(OnboardingGate.completeFromWeb(presenter: .web, defaults: defaults), "idempotent")
  }

  func testWebCannotCompleteTheSwiftUIFlowsGate() {
    XCTAssertFalse(OnboardingGate.completeFromWeb(presenter: .swiftUI, defaults: defaults))
    XCTAssertTrue(OnboardingGate.shouldShow(defaults), "a refused completion writes nothing")
  }

  func testStateReplyCarriesTheGateAndHostFacts() {
    let reply = OnboardingGate.webStateReply(
      presenter: .web, defaults: defaults, platform: .ios, osMajorVersion: 17)
    XCTAssertEqual(reply["ok"] as? Bool, true)
    XCTAssertEqual(reply["shouldShow"] as? Bool, true)
    XCTAssertEqual(reply["platform"] as? String, "ios")
    XCTAssertEqual(reply["osMajorVersion"] as? Int, 17)
    XCTAssertEqual(reply.count, 4)

    let native = OnboardingGate.webStateReply(
      presenter: .swiftUI, defaults: defaults, platform: .macos, osMajorVersion: 15)
    XCTAssertEqual(native["shouldShow"] as? Bool, false, "the web never shows while SwiftUI presents")
    XCTAssertEqual(native["platform"] as? String, "macos")
  }

  // MARK: the web flow needs a web UI that can present it (#282 review P3-1)

  private let d12Bundle = "<script type=\"module\">const a=\"still-onboarding-presenter:web-d12\";</script>"
  private let legacyBundle = "<script type=\"module\">mount(App)</script>"

  func testAWebKeyWithALegacyWebBuildKeepsSwiftUISoOnboardingStillShows() {
    let presenter = OnboardingGate.presenter(fromInfoValue: "web", webUIIndexHTML: { self.legacyBundle })
    XCTAssertEqual(presenter, .swiftUI)
    // Not "neither": the SwiftUI flow presents while the gate is open.
    XCTAssertEqual(OnboardingGate.nativeInitialStep(presenter: presenter, defaults: defaults), 0)
    XCTAssertFalse(OnboardingGate.webShouldShow(presenter: presenter, defaults: defaults))
  }

  func testAMissingOrUnreadableWebUIKeepsSwiftUI() {
    XCTAssertEqual(OnboardingGate.presenter(fromInfoValue: "web", webUIIndexHTML: { nil }), .swiftUI)
    XCTAssertEqual(OnboardingGate.presenter(fromInfoValue: "web", webUIIndexHTML: { "" }), .swiftUI)
  }

  func testAWebKeyWithAD12WebBuildSelectsTheWebFlow() {
    XCTAssertEqual(
      OnboardingGate.presenter(fromInfoValue: "web", webUIIndexHTML: { self.d12Bundle }), .web)
  }

  func testTheWebUIIsNeverReadWithoutTheWebKey() {
    for value: Any? in [nil, "swiftui", "Web", true] {
      var reads = 0
      let presenter = OnboardingGate.presenter(fromInfoValue: value, webUIIndexHTML: {
        reads += 1
        return self.d12Bundle
      })
      XCTAssertEqual(presenter, .swiftUI, "\(String(describing: value))")
      XCTAssertEqual(reads, 0, "builds without the key never read the web bundle")
    }
  }

  func testEveryCombinationShowsExactlyOneOnboardingWhileTheGateIsOpen() {
    for value: Any? in [nil, "web", "swiftui"] {
      for html in [nil, legacyBundle, d12Bundle] as [String?] {
        OnboardingGate.reset(defaults)
        let presenter = OnboardingGate.presenter(fromInfoValue: value, webUIIndexHTML: { html })
        let native = OnboardingGate.nativeInitialStep(presenter: presenter, defaults: defaults) != nil
        // The web shows only when it asks the gate, which only a D12 web build does.
        let webAsks = html == d12Bundle
        let web = webAsks && OnboardingGate.webShouldShow(presenter: presenter, defaults: defaults)
        XCTAssertTrue(
          native != web,
          "key=\(String(describing: value)) d12=\(webAsks): native=\(native) web=\(web)")
      }
    }
  }

  /// The marker is spelled in Swift and in the TypeScript wiring that only D12 builds include.
  func testTheD12MarkerMatchesTheWebWiring() throws {
    let source = try String(
      contentsOf: appleRoot.deletingLastPathComponent().deletingLastPathComponent()
        .appendingPathComponent("packages/app-webview/src/apple-onboarding.ts"),
      encoding: .utf8)
    XCTAssertTrue(
      source.contains("export const D12_WEB_ONBOARDING_MARKER = \"\(OnboardingGate.webD12Marker)\";"),
      "OnboardingGate.webD12Marker must equal D12_WEB_ONBOARDING_MARKER in apple-onboarding.ts")
  }
}
