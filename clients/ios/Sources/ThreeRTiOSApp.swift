import SwiftUI

@main
struct ThreeRTiOSApp: App {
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
    }
}
