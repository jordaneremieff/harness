// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "MarkdownReader",
    platforms: [.macOS(.v26)],
    products: [
        .executable(name: "MarkdownReader", targets: ["MarkdownReader"]),
        .executable(name: "markdown-core", targets: ["markdown-core"]),
    ],
    dependencies: [
        .package(path: "../../../native-pane"),
        .package(url: "https://github.com/swiftlang/swift-cmark.git", exact: "0.9.0"),
    ],
    targets: [
        .target(
            name: "MarkdownCore",
            dependencies: [
                .product(name: "cmark-gfm", package: "swift-cmark"),
                .product(name: "cmark-gfm-extensions", package: "swift-cmark"),
            ]
        ),
        .target(name: "ReaderFeature", dependencies: ["MarkdownCore"]),
        .target(name: "EditorFeature", dependencies: ["MarkdownCore"]),
        .target(name: "MacPlatform", dependencies: ["MarkdownCore", "ReaderFeature"]),
        .executableTarget(name: "markdown-core", dependencies: ["MarkdownCore"]),
        // The offscreen checks (Verification*.swift, AskCheck.swift, CodeAskCheck.swift) compile only
        // under READER_CHECKS: in debug builds and in `node build.mts --checks`, never in the
        // installed release build.
        .executableTarget(
            name: "MarkdownReader",
            dependencies: ["MarkdownCore", "ReaderFeature", "EditorFeature", "MacPlatform", .product(name: "NativePane", package: "native-pane")],
            swiftSettings: [.define("READER_CHECKS", .when(configuration: .debug))]
        ),
        .testTarget(name: "EditorFeatureTests", dependencies: ["EditorFeature", "MarkdownCore"]),
        .testTarget(name: "MarkdownCoreTests", dependencies: ["MarkdownCore"]),
        .testTarget(name: "MacPlatformTests", dependencies: ["MacPlatform", "MarkdownCore"]),
        .testTarget(name: "ReaderFeatureTests", dependencies: ["ReaderFeature", "MarkdownCore"]),
        // Runs the built reader binary in pane mode on a pseudo-terminal.
        .testTarget(name: "MarkdownReaderTests", dependencies: ["MarkdownCore", "EditorFeature", "MarkdownReader"]),
    ]
)
