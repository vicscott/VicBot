import UIKit

@objc(ShareViewController)
class ShareViewController: UIViewController {
    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        let label = UILabel()
        label.text = "Saving to VicBot…"
        label.textAlignment = .center
        label.numberOfLines = 0
        let done = UIButton(type: .system)
        done.setTitle("Done", for: .normal)
        done.isEnabled = false
        done.addTarget(self, action: #selector(closeShare), for: .touchUpInside)
        let stack = UIStackView(arrangedSubviews: [label, done])
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: view.layoutMarginsGuide.centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: view.safeAreaLayoutGuide.centerYAnchor),
            stack.widthAnchor.constraint(lessThanOrEqualTo: view.layoutMarginsGuide.widthAnchor)
        ])
        let inputs = (extensionContext?.inputItems as? [NSExtensionItem]) ?? []
        Task {
            do {
                try await saveShare(inputs)
                label.text = "Saved. Open VicBot to review and send."
            } catch {
                label.text = error.localizedDescription
            }
            done.isEnabled = true
        }
    }

    @objc private func closeShare() {
        extensionContext?.completeRequest(returningItems: nil)
    }
}

private let typeExtensions = [
    "public.zip-archive": "zip", "com.pkware.zip-archive": "zip", "com.adobe.pdf": "pdf",
    "public.plain-text": "txt", "public.comma-separated-values-text": "csv", "public.json": "json",
    "net.daringfireball.markdown": "md"
]

private func loadValue(_ provider: NSItemProvider, type: String) async -> NSSecureCoding? {
    await withCheckedContinuation { continuation in
        provider.loadItem(forTypeIdentifier: type, options: nil) { value, _ in
            continuation.resume(returning: value)
        }
    }
}

private func loadFile(_ provider: NSItemProvider, type: String, to dest: URL, remaining: Int) async throws -> ShareInbox.FileInfo {
    let name = provider.suggestedName
    return try await withCheckedThrowingContinuation { continuation in
        let save: (URL?, Error?) -> Void = { url, err in
            do {
                if let err = err { throw err }
                guard let url = url else { throw ShareInbox.Failure.badFile }
                let file = try ShareInbox.copy(url, to: dest, suggested: name, fileExtension: typeExtensions[type], remaining: remaining)
                continuation.resume(returning: file)
            } catch {
                continuation.resume(throwing: error)
            }
        }
        if type == "public.file-url" {
            provider.loadItem(forTypeIdentifier: type, options: nil) { value, err in
                save(value as? URL, err)
            }
        } else {
            provider.loadFileRepresentation(forTypeIdentifier: type, completionHandler: save)
        }
    }
}

private func saveShare(_ inputs: [NSExtensionItem]) async throws {
    let inbox = try ShareInbox.folder()
    guard try ShareInbox.folders(inbox).count < ShareInbox.maxShares else { throw ShareInbox.Failure.full }
    let id = UUID().uuidString
    let stage = inbox.appendingPathComponent(".\(id)", isDirectory: true)
    try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false)
    defer { try? FileManager.default.removeItem(at: stage) }
    var parts: [String] = []
    var files: [ShareInbox.FileInfo] = []
    var warnings: [String] = []
    var remaining = ShareInbox.maxBytes
    var textRemaining = ShareInbox.maxText

    func append(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty || parts.contains(text) { return }
        if text.count > textRemaining && !warnings.contains("Shared text was shortened.") {
            warnings.append("Shared text was shortened.")
        }
        if textRemaining > 0 {
            let value = String(text.prefix(textRemaining))
            parts.append(value)
            textRemaining -= min(textRemaining, value.count + 2)
        }
    }

    for input in inputs.prefix(ShareInbox.maxFiles) {
        if let text = input.attributedContentText?.string { append(text) }
    }
    let providers = inputs.flatMap { $0.attachments ?? [] }
    for provider in providers.prefix(ShareInbox.maxFiles) {
        let types = provider.registeredTypeIdentifiers
        let candidateExt = URL(fileURLWithPath: provider.suggestedName ?? "Share").pathExtension.lowercased()
        let fileType = types.first { type in
            type == "public.file-url" || (typeExtensions[type] != nil && type != "public.plain-text")
        } ?? (ShareInbox.extensions.contains(candidateExt) ? types.first : nil)
        if fileType == nil, provider.hasItemConformingToTypeIdentifier("public.url"),
           let url = await loadValue(provider, type: "public.url") as? URL, !url.isFileURL {
            append(url.absoluteString)
            continue
        }
        if fileType == nil, provider.hasItemConformingToTypeIdentifier("public.plain-text") {
            let value = await loadValue(provider, type: "public.plain-text")
            if let text = value as? String {
                append(text)
                continue
            }
        }
        let dest = stage.appendingPathComponent("file-\(files.count)")
        do {
            guard let type = fileType ?? types.first else { throw ShareInbox.Failure.badFile }
            let file = try await loadFile(provider, type: type, to: dest, remaining: remaining)
            remaining -= file.size
            files.append(file)
        } catch {
            try? FileManager.default.removeItem(at: dest)
            warnings.append("\(String((provider.suggestedName ?? "Shared file").prefix(100))) could not be read or exceeded the size limit.")
        }
    }
    if providers.count > ShareInbox.maxFiles { warnings.append("Only the first 10 shared items were reviewed.") }
    if parts.isEmpty && files.isEmpty && warnings.isEmpty { warnings.append("The sharing app did not provide readable text or a supported file.") }
    let record = ShareInbox.Record(id: id, text: parts.joined(separator: "\n\n"), files: files, warnings: warnings)
    try JSONEncoder().encode(record).write(to: stage.appendingPathComponent("record.json"), options: .atomic)
    try FileManager.default.moveItem(at: stage, to: inbox.appendingPathComponent(id, isDirectory: true))
}
