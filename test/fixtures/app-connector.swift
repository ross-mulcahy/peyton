import Foundation

@main
struct ConnectorFixture {
    @MainActor static func main() {
        func setting() -> String { (try? String(contentsOfFile:"mode.txt",encoding:.utf8).trimmingCharacters(in:.whitespacesAndNewlines)) ?? "ready" }
        #if PEYTON_CONNECTOR_TEST_LIVE
        let mode = "live"
        #else
        let mode = "fixture"
        #endif
        let connector = PeytonAppConnector(mode:mode,version:"1.2.3",build:"7",state:{ setting().contains("needs-sign-in") ? "needs-sign-in" : "ready" },execute:{ _,complete in
            if setting() == "no-test-message" {
                complete(.failure(.noTestMessage))
            } else if setting() == "backend-failed" {
                complete(.failure(.failed))
            } else if setting() == "delay" {
                DispatchQueue.main.asyncAfter(deadline:.now()+2) { complete(.success(PeytonConnectorAttachment(data:Data("synthetic attachment".utf8),readPreserved:true,labelsPreserved:true,starsPreserved:true))) }
            } else {
                complete(.success(PeytonConnectorAttachment(data:Data("synthetic attachment".utf8),readPreserved:setting() != "changed",labelsPreserved:true,starsPreserved:true)))
            }
        },disconnected:{ exit(0) },saveAs:{ _,complete in
            complete(setting() == "save-as" || setting() == "save-as-twice")
            if setting() == "save-as-twice" { complete(true) }
        })
        connector.start()
        RunLoop.main.run()
    }
}
