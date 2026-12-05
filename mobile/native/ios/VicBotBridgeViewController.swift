import Capacitor
import Foundation

@objc(VicBotBridgeViewController)
class VicBotBridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(VicBotSharePlugin())
    }
}

@objc(VicBotSharePlugin)
class VicBotSharePlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "VicBotSharePlugin"
    let jsName = "VicBotShare"
    let pluginMethods = [
        CAPPluginMethod(name: "list", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "read", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "remove", returnType: CAPPluginReturnPromise)
    ]

    @objc func list(_ call: CAPPluginCall) {
        do {
            call.resolve(["items": try ShareInbox.list()])
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    @objc func read(_ call: CAPPluginCall) {
        do {
            guard let index = call.getInt("index"), (0..<ShareInbox.maxFiles).contains(index),
                  let offset = call.getInt("offset"), (0..<ShareInbox.maxBytes).contains(offset) else {
                throw ShareInbox.Failure.badRequest
            }
            let path = try ShareInbox.item(call.getString("id")).appendingPathComponent("file-\(index)")
            let handle = try FileHandle(forReadingFrom: path)
            defer { try? handle.close() }
            try handle.seek(toOffset: UInt64(offset))
            guard let data = try handle.read(upToCount: ShareInbox.chunk), !data.isEmpty else {
                throw ShareInbox.Failure.badRequest
            }
            call.resolve(["data": data.base64EncodedString()])
        } catch {
            call.reject(error.localizedDescription)
        }
    }

    @objc func remove(_ call: CAPPluginCall) {
        do {
            let url = try ShareInbox.item(call.getString("id"))
            if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
            call.resolve()
        } catch {
            call.reject(error.localizedDescription)
        }
    }
}
