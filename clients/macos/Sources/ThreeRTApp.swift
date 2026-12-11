import AppKit
import SwiftUI

@main
struct ThreeRTApp: App {
    @StateObject private var session = EngineSession()

    var body: some Scene {
        WindowGroup {
            Group {
                if session.isLoaded {
                    ViewportOverlayView(session: session) {
                        session.closeScene()
                    }
                } else {
                    HomeView(session: session)
                }
            }
            .onOpenURL { url in
                session.loadURL(url.absoluteString)
            }
        }
        .commands {
            CommandGroup(replacing: .newItem) {
                Button("Open Local Package...") {
                    openLocalPackageDialog()
                }
                .keyboardShortcut("o", modifiers: .command)

                Button("Close Scene") {
                    session.closeScene()
                }
                .keyboardShortcut("w", modifiers: .command)
                .disabled(!session.isLoaded)
            }

            CommandMenu("Scene") {
                Button("Reload Scene") {
                    session.reloadCurrent()
                }
                .keyboardShortcut("r", modifiers: .command)
                .disabled(!session.isLoaded)

                Button("Reset Camera") {
                    session.resetCamera()
                }
                .disabled(!session.isLoaded)

                Button(session.isHudVisible ? "Hide HUD" : "Show HUD") {
                    session.isHudVisible.toggle()
                }
                .keyboardShortcut("h", modifiers: .command)
                .disabled(!session.isLoaded)
            }

            CommandMenu("Develop") {
                Button("Install threert CLI...") {
                    installCLIFromMenu()
                }
            }
        }
    }

    @MainActor
    private func openLocalPackageDialog() {
        let panel = NSOpenPanel()
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.message = "Select a ThreeRT package directory or threert.json manifest"
        if panel.runModal() == .OK, let url = panel.url {
            session.loadURL(url.path)
        }
    }

    @MainActor
    private func installCLIFromMenu() {
        let service = CLISetupService()
        let alert = NSAlert()
        guard let source = service.findBundledOrWorkspaceCLI() else {
            alert.messageText = "CLI Entrypoint Not Found"
            alert.informativeText = CLISetupError.cliSourceNotFound.localizedDescription
            alert.runModal()
            return
        }
        do {
            let result = try service.installCLI(sourcePath: source)
            alert.messageText = "Installed threert CLI"
            alert.informativeText = "Installed to \(result.installedPath)."
        } catch {
            alert.messageText = "CLI Installation Failed"
            alert.informativeText = error.localizedDescription
        }
        alert.runModal()
    }
}
