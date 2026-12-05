import Foundation

enum ShareInbox {
    static let maxBytes = 20 * 1024 * 1024
    static let maxTextBytes = 2 * 1024 * 1024
    static let maxText = 24_000
    static let maxFiles = 10
    static let maxShares = 12
    static let chunk = 192 * 1024
    static let extensions: Set<String> = ["zip", "pdf", "md", "markdown", "txt", "csv", "json"]
    static let mime: [String: String] = [
        "zip": "application/zip", "pdf": "application/pdf", "txt": "text/plain",
        "md": "text/markdown", "markdown": "text/markdown", "csv": "text/csv", "json": "application/json"
    ]

    enum Failure: LocalizedError {
        case noContainer, full, badFile, tooLarge, badRequest

        var errorDescription: String? {
            switch self {
            case .noContainer: return "This installation of VicBot is missing its share permission. Install a build signed with the VicBot App Group."
            case .full: return "VicBot's share inbox is full. Review existing items and share again."
            case .badFile: return "The sharing app did not provide a supported file."
            case .tooLarge: return "The shared file exceeded the size limit."
            case .badRequest: return "Invalid shared item or file."
            }
        }
    }

    struct FileInfo: Codable {
        let name: String
        let size: Int
        let type: String
    }

    struct Record: Codable {
        let id: String
        let text: String
        let files: [FileInfo]
        let warnings: [String]
    }

    static func folder() throws -> URL {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "VicBotShareGroup") as? String,
              let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else {
            throw Failure.noContainer
        }
        let url = container.appendingPathComponent("share-inbox", isDirectory: true)
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        var folder = url
        var resources = URLResourceValues()
        resources.isExcludedFromBackup = true
        try folder.setResourceValues(resources)
        return folder
    }

    static func folders(_ inbox: URL) throws -> [URL] {
        try FileManager.default.contentsOfDirectory(at: inbox, includingPropertiesForKeys: [.creationDateKey], options: [.skipsHiddenFiles])
            .filter { UUID(uuidString: $0.lastPathComponent) != nil }
            .sorted {
                let left = try? $0.resourceValues(forKeys: [.creationDateKey]).creationDate
                let right = try? $1.resourceValues(forKeys: [.creationDateKey]).creationDate
                return (left ?? .distantPast) < (right ?? .distantPast)
            }
    }

    static func item(_ id: String?) throws -> URL {
        guard let id = id, UUID(uuidString: id) != nil else { throw Failure.badRequest }
        return try folder().appendingPathComponent(id, isDirectory: true)
    }

    static func list() throws -> [[String: Any]] {
        try folders(folder()).compactMap { url in
            let data = try Data(contentsOf: url.appendingPathComponent("record.json"))
            return try JSONSerialization.jsonObject(with: data) as? [String: Any]
        }
    }

    static func copy(_ source: URL, to dest: URL, suggested: String?, fileExtension: String?, remaining: Int) throws -> FileInfo {
        guard source.isFileURL else { throw Failure.badFile }
        let hasAccess = source.startAccessingSecurityScopedResource()
        defer { if hasAccess { source.stopAccessingSecurityScopedResource() } }
        let sourceProps = try source.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard sourceProps.isRegularFile == true, let expected = sourceProps.fileSize, expected > 0 else { throw Failure.badFile }
        let pathExtension = source.pathExtension.lowercased()
        let candidate = suggested?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let candidateExtension = URL(fileURLWithPath: candidate.isEmpty ? "Share" : candidate).pathExtension.lowercased()
        let ext = extensions.contains(candidateExtension) ? candidateExtension : extensions.contains(pathExtension) ? pathExtension : (fileExtension ?? "")
        guard extensions.contains(ext) else { throw Failure.badFile }
        let limit = min(remaining, ext == "zip" || ext == "pdf" ? maxBytes : maxTextBytes)
        guard expected <= limit else { throw Failure.tooLarge }
        let rawName = candidate.isEmpty ? source.lastPathComponent : candidate
        let clean = rawName.components(separatedBy: CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/\\"))).joined(separator: " ")
        let stem = URL(fileURLWithPath: clean.isEmpty ? "Share" : clean).deletingPathExtension().lastPathComponent
        let name = "\(stem.prefix(160)).\(ext)"
        guard FileManager.default.createFile(atPath: dest.path, contents: nil) else { throw Failure.badFile }
        let input = try FileHandle(forReadingFrom: source)
        defer { try? input.close() }
        let output = try FileHandle(forWritingTo: dest)
        defer { try? output.close() }
        var size = 0
        // Keep the Capacitor deployment target (iOS 13.0): read(upToCount:)/write(contentsOf:)
        // need iOS 13.4, while these APIs are available on the whole supported range.
        while true {
            let data = input.readData(ofLength: 65_536)
            if data.isEmpty { break }
            guard data.count <= limit - size else { throw Failure.tooLarge }
            output.write(data)
            size += data.count
        }
        guard size == expected else { throw Failure.badFile }
        return FileInfo(name: name, size: size, type: mime[ext] ?? "application/octet-stream")
    }
}
