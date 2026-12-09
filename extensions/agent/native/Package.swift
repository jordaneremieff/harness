// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "AgentApp",
    platforms: [.macOS(.v26)],
    dependencies: [.package(path: "../../../native-pane")],
    targets: [
        .target(name: "AgentAppCore"),
        .executableTarget(name: "AgentApp", dependencies: [
            "AgentAppCore", .product(name: "NativePane", package: "native-pane"),
        ]),
        .testTarget(name: "AgentAppCoreTests", dependencies: ["AgentAppCore"]),
    ]
)
