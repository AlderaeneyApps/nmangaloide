import Foundation
import UIKit
import UserNotifications

/// Downloads the comics handed over by BackgroundDownloadsPlugin natively, with a background
/// URLSession: iOS itself (not the app) transfers the pages, so downloads keep going with the
/// app in the background, suspended, or closed by the system. The app's web view can't do this:
/// iOS freezes it soon after the app leaves the screen.
///
/// Only one page across all comics is submitted to iOS at a time. Its completion
/// schedules the next page. Pages go to the app's private storage first
/// (`Library/NoCloud/downloading/<id>/`, the same folder the app uses, so an interrupted
/// download resumes where it stopped); when all are there they're packed into `<id>.cbz`
/// in Documents (shown in the Files app), written as `<id>.cbz.part` and renamed when complete.
///
/// iOS wakes the app (in the background) when the session's tasks are done; the app then
/// packs finished comics and schedules retries. The queue is saved to a file so this works
/// even after iOS has closed the app.
final class BackgroundDownloader: NSObject {
    static let shared = BackgroundDownloader()
    static let sessionIdentifier = "com.alderaeney.downloads"

    enum Status: String, Codable {
        case queued, downloading, failed, finished
    }

    struct Page: Codable {
        let number: Int
        let url: String
        /// Its file name in the staging folder and in the CBZ (`001.webp`…).
        let fileName: String
    }

    struct Job: Codable {
        let id: Int
        var title: String
        var detailsJson: String
        var comicInfoXml: String
        var pages: [Page]
        var rateLimits: [String: Int]?
        var retryAfter: Date?
        var status: Status = .queued
        var done = 0
        /// Failed attempts by page file name.
        var attempts: [String: Int] = [:]
    }

    /// Notification texts in the app's language; `{count}`, `{done}`, `{total}` and `{title}` are filled in.
    struct Labels: Codable {
        var titleOne = "Downloading 1 comic"
        var titleOther = "Downloading {count} comics"
        var body = "{done} / {total} pages · {title}"
    }

    /// Attempts per page before the comic's download fails (the same as the app).
    static let pageAttempts = 3
    /// The download notification's id (the same as the app's and the Android service's).
    static let notificationId = "4210"

    /// Called on the main thread when a job's status or progress changes: `{ id, done, total, status }`.
    var listener: (([String: Any]) -> Void)?
    /// From AppDelegate: called once iOS has delivered every event of the session.
    var backgroundCompletionHandler: (() -> Void)?

    /// All state is changed on this queue. Suspended until the session's tasks are known.
    private let queue = DispatchQueue(label: "nMangaloide downloads")
    private var jobs: [Job] = []
    private var labels = Labels()
    private var activeTask: URLSessionTask?
    private var requestStartedAt: Date?
    private var nextRequestAt = Date.distantPast
    private static let requestInterval: TimeInterval = 0.75
    /// What the notification shows while the app is in the background (nil when there's none).
    private var shownKey: String?
    private var appActive = true

    private lazy var session: URLSession = {
        let config = URLSessionConfiguration.background(withIdentifier: Self.sessionIdentifier)
        config.sessionSendsLaunchEvents = true
        config.isDiscretionary = false
        config.httpMaximumConnectionsPerHost = 1
        config.timeoutIntervalForRequest = 60
        let delegateQueue = OperationQueue()
        delegateQueue.maxConcurrentOperationCount = 1
        return URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    }()

    private let files = FileManager.default
    // Plain constants, not `lazy var`s: they're read from both `queue` and the URLSession
    // delegate queue, and initialising a lazy var from two threads at once is a data race.
    private let stagingRoot: URL = FileManager.default.urls(for: .libraryDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("NoCloud", isDirectory: true)
        .appendingPathComponent("downloading", isDirectory: true)
    private let downloadFolder: URL = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
    private let stateFile: URL = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        .appendingPathComponent("background-downloads.json")

    private override init() {
        super.init()
        queue.suspend()
        DispatchQueue.main.async {
            self.appActive = UIApplication.shared.applicationState == .active
            NotificationCenter.default.addObserver(
                self, selector: #selector(self.didBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
            NotificationCenter.default.addObserver(
                self, selector: #selector(self.didEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        }
        restore()
        // Reconnects to the tasks left from before the app was closed; nothing else runs until they're known.
        session.getAllTasks { tasks in
            // Older versions submitted whole comics. Keep at most one valid task.
            for task in tasks.sorted(by: { $0.taskIdentifier < $1.taskIdentifier }) where task.state != .completed {
                guard task.state == .running, self.activeTask == nil, let description = task.taskDescription,
                      let (id, name) = self.parse(description), let index = self.index(of: id),
                      self.jobs[index].status != .failed,
                      self.jobs[index].pages.contains(where: { $0.fileName == name }) else {
                    task.cancel()
                    continue
                }
                self.activeTask = task
            }
            self.queue.resume()
            self.queue.async { self.startNextPage() }
        }
    }

    /// Creates the session (once), so iOS can deliver its events; called at launch.
    func start() {
        _ = session
    }

    // MARK: - API (BackgroundDownloadsPlugin)

    /// Queues a comic, or updates it if it's already waiting or downloading (its progress is
    /// kept); a failed one starts again. Calls back with its state; a comic whose CBZ is
    /// already in the download folder (finished while the app was away) is reported finished.
    func enqueue(_ incoming: Job, completion: @escaping ([String: Any]) -> Void) {
        queue.async {
            if let index = self.index(of: incoming.id), self.jobs[index].status != .failed {
                self.jobs[index].title = incoming.title
                self.jobs[index].detailsJson = incoming.detailsJson
                self.jobs[index].comicInfoXml = incoming.comicInfoXml
                self.jobs[index].pages = incoming.pages
                self.save()
                self.startNextPage()
                completion(self.currentState(incoming))
                return
            }
            if self.index(of: incoming.id) == nil, self.files.fileExists(atPath: self.cbzURL(incoming.id).path) {
                var finished = incoming
                finished.status = .finished
                finished.done = incoming.pages.count
                completion(self.state(finished))
                return
            }
            self.jobs.removeAll { $0.id == incoming.id }
            self.jobs.append(incoming)
            self.save()
            self.startNextPage()
            completion(self.currentState(incoming))
        }
    }

    /// Stops a download and deletes its files.
    func cancel(_ id: Int, completion: @escaping () -> Void) {
        queue.async {
            self.jobs.removeAll { $0.id == id }
            self.save()
            if let description = self.activeTask?.taskDescription, self.parse(description)?.0 == id {
                // Keep the slot occupied until the cancellation callback arrives.
                self.activeTask?.cancel()
            }
            self.deleteFiles(id)
            self.updateNotification()
            completion()
        }
    }

    /// The comics handed over and their state (finished ones are no longer listed).
    func list(completion: @escaping ([[String: Any]]) -> Void) {
        queue.async {
            completion(self.jobs.map(self.state))
        }
    }

    func setLabels(_ value: Labels, completion: @escaping () -> Void) {
        queue.async {
            self.labels = value
            self.save()
            completion()
        }
    }

    // MARK: - Scheduling

    /// Called only on queue. Enqueueing another comic cannot bypass the current page or its retry.
    private func startNextPage() {
        guard activeTask == nil else { return }
        while let index = jobs.firstIndex(where: { $0.status == .queued || $0.status == .downloading }) {
            let id = jobs[index].id
            let pages = jobs[index].pages
            let missing = pages.filter { !isSaved(id, $0) }
            jobs[index].done = pages.count - missing.count
            if !pages.isEmpty && missing.isEmpty {
                pack(at: index)
                continue
            }
            guard let page = missing.min(by: { $0.number < $1.number }), let url = URL(string: page.url) else {
                jobs[index].status = .failed
                save()
                changed(jobs[index])
                continue
            }
            jobs[index].status = .downloading
            changed(jobs[index])
            let task = session.downloadTask(with: URLRequest(url: url))
            task.taskDescription = key(id, page.fileName)
            let earliest = max(nextRequestAt, jobs[index].retryAfter ?? .distantPast)
            if earliest > Date() {
                task.earliestBeginDate = earliest
            }
            activeTask = task
            task.resume()
            return
        }
    }

    private func pageFailed(_ description: String, rateLimited: Bool) {
        guard let (id, fileName) = parse(description), let index = index(of: id) else { return }
        let attempts = (jobs[index].attempts[fileName] ?? 0) + 1
        jobs[index].attempts[fileName] = attempts
        if attempts >= Self.pageAttempts {
            jobs[index].status = .failed
            changed(jobs[index])
            updateNotification()
        } else if rateLimited {
            let count = (jobs[index].rateLimits?[fileName] ?? 0) + 1
            if jobs[index].rateLimits == nil { jobs[index].rateLimits = [:] }
            jobs[index].rateLimits?[fileName] = count
            jobs[index].retryAfter = Date().addingTimeInterval(30 * Double(count))
        } else {
            jobs[index].retryAfter = Date().addingTimeInterval(TimeInterval(attempts))
        }
        save()
    }

    /// Packs a job whose pages are all saved into `<id>.cbz`, then forgets it.
    private func pack(at index: Int) {
        let job = jobs[index]
        let id = job.id
        // Packing takes a few seconds for a large comic: ask for time in case the app is leaving.
        let task = UIApplication.shared.beginBackgroundTask(withName: "nMangaloide pack \(id)")
        defer {
            UIApplication.shared.endBackgroundTask(task)
        }
        do {
            try writeCbz(job)
            try? files.removeItem(at: stagingDir(id))
            jobs.remove(at: index)
            save()
            var finished = job
            finished.status = .finished
            finished.done = job.pages.count
            changed(finished)
        } catch {
            try? files.removeItem(at: partURL(id))
            jobs[index].status = .failed
            save()
            changed(jobs[index])
        }
        updateNotification()
    }

    // MARK: - CBZ

    /// gallery.json, ComicInfo.xml and the pages, stored uncompressed (the images already are), like the app's ZipWriter.
    private func writeCbz(_ job: Job) throws {
        let part = partURL(job.id)
        try? files.removeItem(at: part)
        guard files.createFile(atPath: part.path, contents: nil) else {
            throw CocoaError(.fileWriteUnknown)
        }
        let handle = try FileHandle(forWritingTo: part)
        var zip = StoredZip()
        do {
            try zip.add("gallery.json", Data(job.detailsJson.utf8), to: handle)
            try zip.add("ComicInfo.xml", Data(job.comicInfoXml.utf8), to: handle)
            for page in job.pages.sorted(by: { $0.number < $1.number }) {
                try autoreleasepool {
                    try zip.add(page.fileName, Data(contentsOf: stagingDir(job.id).appendingPathComponent(page.fileName)), to: handle)
                }
            }
            try zip.finish(handle)
            try handle.close()
        } catch {
            try? handle.close()
            throw error
        }
        let cbz = cbzURL(job.id)
        try? files.removeItem(at: cbz)
        try files.moveItem(at: part, to: cbz)
    }

    // MARK: - Notification

    @objc private func didBecomeActive() {
        queue.async {
            self.appActive = true
            // The app shows its own progress (and removes its notification) while open.
            self.shownKey = nil
        }
    }

    @objc private func didEnterBackground() {
        queue.async {
            self.appActive = false
            // The app posts the notification as it leaves; this only follows what changes after.
            self.shownKey = self.notificationKey()
        }
    }

    private func notificationKey() -> String? {
        let active = jobs.filter { $0.status == .queued || $0.status == .downloading }
        guard let current = active.first(where: { $0.status == .downloading }) ?? active.first else {
            return nil
        }
        return "\(active.count)|\(current.title)"
    }

    /// While the app is in the background (its web view frozen), updates the notification when
    /// the comic or the count changes (iOS shows each update as an alert), and removes it when done.
    private func updateNotification() {
        guard !appActive else {
            return
        }
        let key = notificationKey()
        guard key != shownKey else {
            return
        }
        shownKey = key
        let center = UNUserNotificationCenter.current()
        let active = jobs.filter { $0.status == .queued || $0.status == .downloading }
        guard let current = active.first(where: { $0.status == .downloading }) ?? active.first else {
            center.removePendingNotificationRequests(withIdentifiers: [Self.notificationId])
            center.removeDeliveredNotifications(withIdentifiers: [Self.notificationId])
            return
        }
        let content = UNMutableNotificationContent()
        content.title = (active.count == 1 ? labels.titleOne : labels.titleOther)
            .replacingOccurrences(of: "{count}", with: String(active.count))
        content.body = labels.body
            .replacingOccurrences(of: "{done}", with: String(current.done))
            .replacingOccurrences(of: "{total}", with: String(current.pages.count))
            .replacingOccurrences(of: "{title}", with: current.title)
        content.threadIdentifier = "downloads"
        center.add(UNNotificationRequest(identifier: Self.notificationId, content: content, trigger: nil))
    }

    // MARK: - State

    private func changed(_ job: Job) {
        let event = state(job)
        DispatchQueue.main.async {
            self.listener?(event)
        }
    }

    /// A job's state after startNextPage(), which may have packed it already (it's then no longer listed).
    private func currentState(_ job: Job) -> [String: Any] {
        if let index = index(of: job.id) {
            return state(jobs[index])
        }
        var finished = job
        finished.status = .finished
        finished.done = job.pages.count
        return state(finished)
    }

    private func state(_ job: Job) -> [String: Any] {
        ["id": job.id, "done": job.done, "total": job.pages.count, "status": job.status.rawValue]
    }

    private struct Saved: Codable {
        var jobs: [Job]
        var labels: Labels
    }

    private func save() {
        do {
            try files.createDirectory(at: stateFile.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(Saved(jobs: jobs, labels: labels)).write(to: stateFile, options: .atomic)
        } catch {
            // Kept in memory; the app hands the queue over again when opened.
        }
    }

    private func restore() {
        guard let data = try? Data(contentsOf: stateFile), let saved = try? JSONDecoder().decode(Saved.self, from: data) else {
            return
        }
        jobs = saved.jobs.filter { $0.status != .finished }
        labels = saved.labels
    }

    /// iOS has delivered every event and they've been handled: it can suspend the app again.
    private func finishIfIdle() {
        DispatchQueue.main.async {
            let handler = self.backgroundCompletionHandler
            self.backgroundCompletionHandler = nil
            handler?()
        }
    }

    // MARK: - Files

    private func index(of id: Int) -> Int? {
        jobs.firstIndex { $0.id == id }
    }

    private func key(_ id: Int, _ fileName: String) -> String {
        "\(id)/\(fileName)"
    }

    private func parse(_ description: String) -> (Int, String)? {
        let parts = description.split(separator: "/", maxSplits: 1).map(String.init)
        guard parts.count == 2, let id = Int(parts[0]) else {
            return nil
        }
        return (id, parts[1])
    }

    private func stagingDir(_ id: Int) -> URL {
        stagingRoot.appendingPathComponent(String(id), isDirectory: true)
    }

    private func isSaved(_ id: Int, _ page: Page) -> Bool {
        files.fileExists(atPath: stagingDir(id).appendingPathComponent(page.fileName).path)
    }

    private func cbzURL(_ id: Int) -> URL {
        downloadFolder.appendingPathComponent("\(id).cbz")
    }

    private func partURL(_ id: Int) -> URL {
        downloadFolder.appendingPathComponent("\(id).cbz.part")
    }

    /// The staged pages and any part file of a cancelled download (the app deletes them too).
    private func deleteFiles(_ id: Int) {
        try? files.removeItem(at: stagingDir(id))
        try? files.removeItem(at: partURL(id))
    }
}

// MARK: - URLSession events

extension BackgroundDownloader: URLSessionDownloadDelegate {
    /// The file must be moved before this returns. Only a complete, successful response is kept,
    /// moved straight to its page file (so a partial page is never taken for a saved one).
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let description = downloadTask.taskDescription, case let (id, fileName)? = parse(description),
              let response = downloadTask.response as? HTTPURLResponse, (200..<300).contains(response.statusCode),
              let size = (try? files.attributesOfItem(atPath: location.path))?[.size] as? NSNumber, size.intValue > 0 else {
            return
        }
        let dir = stagingDir(id)
        let file = dir.appendingPathComponent(fileName)
        do {
            try files.createDirectory(at: dir, withIntermediateDirectories: true)
            try? files.removeItem(at: file)
            try files.moveItem(at: location, to: file)
        } catch {
            // Counted as a failed attempt in didCompleteWithError.
        }
    }

    // Use the actual request start, since iOS can delay a scheduled background transfer.
    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        let start = metrics.transactionMetrics.last?.requestStartDate
        queue.async {
            if self.activeTask?.taskIdentifier == task.taskIdentifier {
                self.requestStartedAt = start
            }
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let description = task.taskDescription else { return }
        queue.async {
            guard self.activeTask?.taskIdentifier == task.taskIdentifier else { return }
            self.activeTask = nil
            // Without metrics, conservatively count the interval from completion.
            self.nextRequestAt = (self.requestStartedAt ?? Date()).addingTimeInterval(Self.requestInterval)
            self.requestStartedAt = nil
            defer { self.startNextPage() }
            guard (error as? URLError)?.code != .cancelled, let (id, name) = self.parse(description) else { return }
            let file = self.stagingDir(id).appendingPathComponent(name)
            if error != nil || !self.files.fileExists(atPath: file.path) {
                self.pageFailed(description, rateLimited: (task.response as? HTTPURLResponse)?.statusCode == 429)
            }
        }
    }

    /// Every event iOS had for the app has been delivered (it was woken in the background for them).
    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        queue.async {
            self.updateNotification()
            self.finishIfIdle()
        }
    }
}

/// A ZIP writer with uncompressed ("stored") entries and UTF-8 names, written as it goes.
private struct StoredZip {
    private struct Record {
        let name: Data
        let crc: UInt32
        let size: UInt32
        let offset: UInt32
    }

    private var records: [Record] = []
    private var offset: UInt32 = 0
    private let time: UInt16
    private let date: UInt16

    init(now: Date = Date()) {
        let c = Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: now)
        time = UInt16((c.hour ?? 0) << 11 | (c.minute ?? 0) << 5 | (c.second ?? 0) / 2)
        date = UInt16((max(c.year ?? 1980, 1980) - 1980) << 9 | (c.month ?? 1) << 5 | (c.day ?? 1))
    }

    /// The comic doesn't fit a plain ZIP (over 4 GB, or 65 535 files): its download fails
    /// instead of the arithmetic below trapping (crashing the app).
    struct TooLarge: Error {}

    mutating func add(_ fileName: String, _ data: Data, to handle: FileHandle) throws {
        let name = Data(fileName.utf8)
        guard let size = UInt32(exactly: data.count), let nameLength = UInt16(exactly: name.count),
              let next = UInt32(exactly: UInt64(offset) + 30 + UInt64(name.count) + UInt64(data.count)),
              records.count < Int(UInt16.max) else {
            throw TooLarge()
        }
        let crc = CRC32.checksum(data)
        var header = Data()
        header.le32(0x0403_4b50)
        header.le16(20) // version needed
        header.le16(0x0800) // UTF-8 names
        header.le16(0) // stored
        header.le16(time)
        header.le16(date)
        header.le32(crc)
        header.le32(size)
        header.le32(size)
        header.le16(nameLength)
        header.le16(0)
        header.append(name)
        try handle.write(contentsOf: header)
        try handle.write(contentsOf: data)
        records.append(Record(name: name, crc: crc, size: size, offset: offset))
        offset = next
    }

    func finish(_ handle: FileHandle) throws {
        guard let count = UInt16(exactly: records.count) else {
            throw TooLarge()
        }
        var central = Data()
        for record in records {
            central.le32(0x0201_4b50)
            central.le16(20) // version made by
            central.le16(20) // version needed
            central.le16(0x0800)
            central.le16(0)
            central.le16(time)
            central.le16(date)
            central.le32(record.crc)
            central.le32(record.size)
            central.le32(record.size)
            central.le16(UInt16(record.name.count))
            central.le16(0) // extra
            central.le16(0) // comment
            central.le16(0) // disk
            central.le16(0) // internal attributes
            central.le32(0) // external attributes
            central.le32(record.offset)
            central.append(record.name)
        }
        var end = Data()
        end.le32(0x0605_4b50)
        end.le16(0)
        end.le16(0)
        end.le16(count)
        end.le16(count)
        guard let centralSize = UInt32(exactly: central.count) else {
            throw TooLarge()
        }
        end.le32(centralSize)
        end.le32(offset)
        end.le16(0)
        try handle.write(contentsOf: central)
        try handle.write(contentsOf: end)
    }
}

private enum CRC32 {
    private static let table: [UInt32] = (0..<256).map { n in
        var c = UInt32(n)
        for _ in 0..<8 {
            c = c & 1 != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1
        }
        return c
    }

    static func checksum(_ data: Data) -> UInt32 {
        var crc: UInt32 = 0xFFFF_FFFF
        data.withUnsafeBytes { (bytes: UnsafeRawBufferPointer) in
            for byte in bytes {
                crc = table[Int((crc ^ UInt32(byte)) & 0xFF)] ^ (crc >> 8)
            }
        }
        return crc ^ 0xFFFF_FFFF
    }
}

private extension Data {
    mutating func le16(_ value: UInt16) {
        Swift.withUnsafeBytes(of: value.littleEndian) { append(contentsOf: $0) }
    }

    mutating func le32(_ value: UInt32) {
        Swift.withUnsafeBytes(of: value.littleEndian) { append(contentsOf: $0) }
    }
}
